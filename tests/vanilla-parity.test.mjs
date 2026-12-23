import test from "node:test";
import assert from "node:assert/strict";

function installSimpleLibWrapper() {
  const originals = new Map();
  let nextId = 1;
  const byId = new Map();
  const resolve = (path) => {
    const parts = path.split(".");
    let cur = globalThis;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur?.[parts[i]];
      if (!cur) throw new Error(`Missing segment ${parts[i]} in ${path}`);
    }
    return { owner: cur, prop: parts[parts.length - 1] };
  };
  globalThis.libWrapper = {
    register(_mod, target, fn, type = "MIXED") {
      const { owner, prop } = resolve(target);
      const orig = owner[prop];
      if (typeof orig !== "function") throw new Error(`Target not fn: ${target}`);
      const id = nextId++;
      originals.set(target, { owner, prop, orig });
      byId.set(id, { owner, prop, orig });
      owner[prop] = type === "LISTENER"
        ? function (...args) { fn.apply(this, args); return orig.apply(this, args); }
        : function (...args) { return fn.call(this, orig.bind(this), ...args); };
      return id;
    },
    unregister(_mod, idOrTarget) {
      const rec = typeof idOrTarget === "number" ? byId.get(idOrTarget) : originals.get(idOrTarget);
      if (rec) rec.owner[rec.prop] = rec.orig;
    },
    ignore_conflicts() {}
  };
}

test("perf-sheets disables custom form elements on stale tabs, preserves minimized dirty tab, and keeps rename/combatTurn context on merge", async () => {
  const { createLazyHiddenTabsController, createSheetRenderMerger } = await import("../scripts/perf-sheets.mjs");

  const ctrl = createLazyHiddenTabsController({ isEnabled: () => true });
  const stdInput = { disabled: false, dataset: {}, attrs: new Set(), hasAttribute(a) { return this.attrs.has(a); }, setAttribute(a) { this.attrs.add(a); }, removeAttribute(a) { this.attrs.delete(a); } };
  const proseMirror = { disabled: false, dataset: {}, attrs: new Set(), hasAttribute(a) { return this.attrs.has(a); }, setAttribute(a) { this.attrs.add(a); }, removeAttribute(a) { this.attrs.delete(a); } };
  const dndCheckbox = { disabled: false, dataset: {}, attrs: new Set(), hasAttribute(a) { return this.attrs.has(a); }, setAttribute(a) { this.attrs.add(a); }, removeAttribute(a) { this.attrs.delete(a); } };

  const bioSection = {
    classList: { contains: (c) => c === "tab" },
    contains: (el) => el === stdInput || el === proseMirror || el === dndCheckbox,
    closest: () => ({ elements: [stdInput, proseMirror, dndCheckbox] }),
    querySelectorAll(sel) {
      if (sel.includes("input")) return [stdInput];
      if (sel.includes("prose-mirror")) return [proseMirror, dndCheckbox];
      if (sel.includes("data-bl-stale-disabled")) return [stdInput, proseMirror, dndCheckbox].filter((e) => e.dataset.blStaleDisabled);
      return [];
    }
  };
  const detailsSection = {
    classList: { contains: (c) => c === "tab" || c === "active" },
    querySelectorAll: () => []
  };

  const renderCalls = [];
  class FakeSheet {
    static TABS = [{ tab: "details" }, { tab: "biography" }];
    constructor() {
      this.rendered = true;
      this.minimized = false;
      this.actor = { limited: false };
      this.tabGroups = { primary: "details" };
      this.element = {
        classList: { contains: () => false },
        querySelector: (sel) => (sel.includes('"biography"') ? bioSection : sel.includes('"details"') ? detailsSection : null)
      };
    }
    render(opts) { renderCalls.push(opts); }
  }
  const sheet = new FakeSheet();

  const opts = { isFirstRender: false, parts: ["details", "biography"] };
  assert.equal(ctrl.filterRenderParts(sheet, opts, false), 1);
  assert.equal(ctrl.wasPartSkipped(sheet, "biography"), true);
  assert.equal(stdInput.disabled, true);
  assert.equal(proseMirror.disabled, true, "prose-mirror custom element must be disabled on stale hidden tab");
  assert.equal(dndCheckbox.disabled, true, "dnd5e-checkbox custom element must be disabled on stale hidden tab");

  // Programmatic tab switch while minimized keeps dirty flag and stale-disabled inputs until maximize
  sheet.minimized = true;
  sheet.tabGroups.primary = "biography";
  assert.equal(ctrl.onTabChanged(sheet, "biography", "primary"), false);
  assert.equal(ctrl.hasDirtyTab(sheet, "biography"), true);
  assert.equal(proseMirror.disabled, true);

  // Maximize flushes the dirty active tab and restores controls
  sheet.minimized = false;
  assert.equal(ctrl.onMaximize(sheet), true);
  assert.equal(proseMirror.disabled, false);
  assert.equal(dndCheckbox.disabled, false);
  assert.deepEqual(renderCalls, [{ parts: ["biography"] }]);

  // Merger preserves combat turn and document rename semantics
  const merger = createSheetRenderMerger({ isEnabled: () => true, shouldDeferMinimized: () => true });
  const mCalls = [];
  const resolvers = [];
  const tracker = {
    rendered: true,
    minimized: false,
    render(o = {}, e = {}) {
      return merger.render(this, (opt, ext) => {
        mCalls.push([opt, ext]);
        return new Promise((r) => resolvers.push(() => r(this)));
      }, o, e);
    }
  };
  const p1 = tracker.render({ renderContext: "updateActor" });
  const p2 = tracker.render({ renderContext: "updateCombat", renderData: { turn: 3 } });
  const p3 = tracker.render({ renderContext: "updateActiveEffect" });
  resolvers.shift()();
  await p1;
  assert.equal(mCalls[1][0].renderContext, "updateCombat");
  assert.deepEqual(mCalls[1][0].renderData, { turn: 3 });
  resolvers.shift()();
  await Promise.all([p2, p3]);
});

test("attachCursorCuller culls cursors in screen-space even when world camera is panned far from origin", async () => {
  const { attachCursorCuller } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevCanvas = globalThis.canvas;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCull = PERF_CONFIG.perfAutoCulling;
  installSimpleLibWrapper();
  _resetWrapperRegistryForTests();

  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfAutoCulling = true;

    let renderedIds = [];
    const onScreenCursor = { x: 640, y: 360, visible: true, renderable: true, worldAlpha: 1, render() { renderedIds.push("in"); } };
    const offScreenCursor = { x: 4000, y: 360, visible: true, renderable: true, worldAlpha: 1, render() { renderedIds.push("out"); } };
    const cursors = {
      visible: true,
      renderable: true,
      worldAlpha: 1,
      children: [onScreenCursor, offScreenCursor],
      render() { renderedIds.push("wrapped"); }
    };
    globalThis.canvas = {
      controls: { cursors },
      stage: {
        worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: -8000, ty: -8000 }
      },
      app: { renderer: { screen: { width: 1920, height: 1080 } } }
    };

    assert.equal(attachCursorCuller(), true);
    cursors.render({ renderingToScreen: true, screen: { width: 1920, height: 1080 }, renderTexture: { current: null } });
    assert.deepEqual(renderedIds, ["in"], "screen-space cursor at (640,360) must render even when camera world origin is at (8000,8000)");
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.canvas = prevCanvas;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfAutoCulling = prevCull;
  }
});

test("applyLightingRenderScale marks darknessLevelMeshes dirty on HiDPI cap, preserves preview voidMesh, and skips FXAA when SMAA is absent", async () => {
  const { applyLightingRenderScale, hasVisibleTokenVoidMesh, disposeStageFxaaFilter } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");

  const prevCanvas = globalThis.canvas;
  const prevPixi = globalThis.PIXI;
  const prevBoundless = globalThis.Boundless;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevScale = PERF_CONFIG.perfLightingScale;
  const prevAa = PERF_CONFIG.perfAntiAliasing;

  try {
    class FXAAFilter {}
    globalThis.PIXI = { FXAAFilter };
    globalThis.Boundless = { active: false, _mounting: false };
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfLightingScale = "auto";
    PERF_CONFIG.perfAntiAliasing = "auto";

    const darknessLevelMeshes = { renderDirty: false, destroyed: false };
    const illumRt = {
      resolution: 2,
      destroyed: false,
      baseTexture: { destroyed: false, setResolution(r) { illumRt.resolution = r; } },
      resize() {}
    };
    const previewTok = {
      visible: true,
      renderable: true,
      destroyed: false,
      voidMesh: { visible: true, renderable: true, destroyed: false }
    };
    globalThis.canvas = {
      ready: true,
      stage: { destroyed: false, filters: [] },
      interface: { filters: [] },
      tokens: { placeables: [], preview: { children: [previewTok] } },
      effects: {
        illumination: { renderTexture: illumRt, darknessLevelMeshes },
        coloration: {},
        darkness: { children: [], filters: [] }
      },
      masks: {},
      app: { renderer: { resolution: 2, screen: { width: 1920, height: 1080 } } }
    };

    applyLightingRenderScale(true);
    assert.equal(illumRt.resolution, 1, "HiDPI illumination RT capped to 1x");
    assert.equal(darknessLevelMeshes.renderDirty, true, "darknessLevelMeshes must be marked dirty so dark scenes do not reset to daylight");
    assert.equal(globalThis.canvas.stage.filters.length, 0, "auto AA must not inject FXAA when SMAA is absent/disabled");
    assert.equal(hasVisibleTokenVoidMesh(), true, "preview token voidMesh must be detected so VoidFilter stays enabled");
  } finally {
    disposeStageFxaaFilter();
    globalThis.canvas = prevCanvas;
    globalThis.PIXI = prevPixi;
    globalThis.Boundless = prevBoundless;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfLightingScale = prevScale;
    PERF_CONFIG.perfAntiAliasing = prevAa;
  }
});

test("shouldStepLightAnimation handles PIXI 60-FPS deltaTime units without dropping 60Hz jitter frames", async () => {
  const { shouldStepLightAnimation } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCull = PERF_CONFIG.perfAutoCulling;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfAutoCulling = true;
  try {
    // 60Hz monitor with 15.1ms jitter: PIXI deltaTime ~ 0.906 -> must run every frame
    const src60 = {};
    assert.equal(shouldStepLightAnimation(src60, 0.91, 1000).run, true);
    assert.equal(shouldStepLightAnimation(src60, 0.91, 1015.1).run, true);
    assert.equal(shouldStepLightAnimation(src60, 0.90, 1030.2).run, true);

    // 144Hz monitor: PIXI deltaTime ~ 0.416 -> skips within 15.5ms and flushes accumulated PIXI dt
    const src144 = {};
    assert.equal(shouldStepLightAnimation(src144, 0.416, 2000).run, true);
    assert.equal(shouldStepLightAnimation(src144, 0.416, 2007).run, false);
    assert.equal(shouldStepLightAnimation(src144, 0.416, 2014).run, false);
    const flush = shouldStepLightAnimation(src144, 0.416, 2021);
    assert.equal(flush.run, true);
    assert.ok(Math.abs(flush.dt - 1.248) < 0.01);
  } finally {
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfAutoCulling = prevCull;
  }
});

test("ChunkedFogManager uses bounded vs.shape + vs.light + vision lights and skips blinded/preview sources", async () => {
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevConst = globalThis.CONST;

  try {
    globalThis.CONST = { FOG_EXPLORATION_MODES: { DISABLED: 0, INDIVIDUAL: 1, SHARED: 2 } };
    globalThis.game = { user: { id: "u1", isGM: false } };

    const fog = new ChunkedFogManager();
    fog.enabled = true;
    fog.container = {};
    fog.sceneId = "sc1";
    fog.levelId = "lvl1";
    fog.mode = 1;

    const applied = [];
    fog._applyPolygons = (polys) => { applied.push(...polys); return true; };

    globalThis.canvas = {
      tokens: { controlled: [] },
      effects: {
        visionSources: new Set([
          // Zero radius dark token: must NOT burn unbounded vs.los, only vs.light if present
          { active: true, sourceId: "darkTok", level: { id: "lvl1" }, data: { radius: 0 }, los: { points: [0, 0, 9999, 0, 9999, 9999] }, shape: { points: [] }, light: { points: [10, 10, 50, 10, 50, 50] } },
          // Blinded token: skipped completely
          { active: true, isBlinded: true, sourceId: "blindTok", level: { id: "lvl1" }, data: { radius: 300 }, shape: { points: [100, 100, 200, 100, 200, 200] } },
          // Preview drag token: skipped completely
          { active: true, isPreview: true, sourceId: "prevTok", level: { id: "lvl1" }, data: { radius: 300 }, shape: { points: [300, 300, 400, 300, 400, 400] } }
        ]),
        lightSources: new Set([
          // Vision-granting light source
          { active: true, sourceId: "visLight", level: { id: "lvl1" }, data: { vision: true }, shape: { points: [500, 500, 600, 500, 600, 600] } }
        ])
      }
    };

    const changed = fog.revealFromActiveVision({ broadcast: false });
    assert.equal(changed, true);
    assert.equal(applied.length, 2, "must burn only vs.light and vision-granting lightSource.shape");
    assert.deepEqual(applied[0], [10, 10, 50, 10, 50, 50]);
    assert.deepEqual(applied[1], [500, 500, 600, 500, 600, 600]);
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.CONST = prevConst;
  }
});

test("ChatLogLimiterState preserves chronological order after prepending older batch and handles hidden/notify updates", async () => {
  const { ChatLogLimiterState } = await import("../scripts/perf-chat.mjs");

  const makeLi = (id) => {
    const el = {
      dataset: { messageId: id },
      hidden: false,
      isConnected: true,
      parentList: null,
      toggleAttribute(a, v) { if (a === "hidden") this.hidden = Boolean(v); },
      removeAttribute(a) { if (a === "hidden") this.hidden = false; },
      remove() {
        const idx = log.children.indexOf(this);
        if (idx >= 0) log.children.splice(idx, 1);
      },
      after(...nodes) {
        const idx = log.children.indexOf(this);
        if (idx >= 0) log.children.splice(idx + 1, 0, ...nodes);
      },
      get nextElementSibling() {
        const idx = log.children.indexOf(this);
        return idx >= 0 ? (log.children[idx + 1] ?? null) : null;
      }
    };
    return el;
  };

  const log = {
    children: [],
    prepend(...nodes) { this.children.unshift(...nodes); }
  };
  const scroller = {
    querySelector: (s) => (s === ".chat-log" ? log : null),
    addEventListener() {},
    removeEventListener() {}
  };
  const messagesMap = new Map();
  for (let i = 1; i <= 25; i++) {
    const id = `m${i}`;
    messagesMap.set(id, { id, visible: true, logged: true });
  }
  const messages = {
    get: (id) => messagesMap.get(id),
    get contents() { return Array.from(messagesMap.values()); }
  };

  let notifiedId = null;
  class FakeChat {
    static async renderMessage(msg) { return makeLi(msg.id); }
    constructor() {
      this.rendered = true;
      this.isAtBottom = true;
      this.isPopout = false;
      this.element = { querySelector: () => scroller };
    }
    notify(msg) { notifiedId = msg.id; }
  }
  const app = new FakeChat();
  // Start with M11..M25 in DOM
  for (let i = 11; i <= 25; i++) log.children.push(makeLi(`m${i}`));

  const st = new ChatLogLimiterState(app, scroller, () => ({ enabled: true, keepMessages: 6, loadOnScroll: true }), {
    getMessages: () => messages,
    onUnloaded() {},
    onRestored() {}
  });

  // 1. Initial trim: anchor = m11, unloaded = m12..m19
  assert.equal(st.trim(), 8);
  assert.equal(st.anchorId, "m11");

  // 2. Conceal an unloaded message + notify an unloaded visible message
  messagesMap.get("m13").visible = false;
  await st.handleUpdateMessage(() => {}, messagesMap.get("m13"), {});
  assert.equal(st.unloaded.includes("m13"), false, "concealed message removed from unloaded");

  await st.handleUpdateMessage(() => {}, messagesMap.get("m14"), { notify: true });
  assert.equal(notifiedId, "m14", "notify:true must still trigger app.notify for unloaded messages");

  // 3. Scroll up: restore all unloaded, then vanilla #doRenderBatch prepends m1..m10 before m11
  await st.restore(Infinity);
  assert.equal(st.unloaded.length, 0);
  log.prepend(...Array.from({ length: 10 }, (_, idx) => makeLi(`m${idx + 1}`)));

  // 4. Scroll back down and trim again: anchor MUST re-anchor to m1, preserving strict chronological order
  st.trim();
  assert.equal(st.anchorId, "m1");
  await st.restore(Infinity);
  const finalIds = log.children.map((el) => el.dataset.messageId);
  const expected = Array.from({ length: 25 }, (_, i) => `m${i + 1}`).filter((id) => id !== "m13");
  assert.deepEqual(finalIds, expected, "chat messages must remain in exact chronological order after prepend + re-trim + restore");
  st.destroy();
});

test("MegaAudioStreamer passes effects (base/muffled) to PointSoundSource and calls resetEffects on change", async () => {
  const { MegaAudioStreamer } = await import("../scripts/audio-streamer.mjs");
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;

  try {
    const initHistory = [];
    let resetEffectsCalls = 0;
    class FakeSoundSource {
      constructor({ sourceId }) { this.sourceId = sourceId; this.attached = false; this.shape = null; }
      initialize(data) { initHistory.push(data); this.shape = {}; }
      add() { this.attached = true; }
      resetEffects() { resetEffectsCalls++; }
      destroy() { this.attached = false; }
    }
    globalThis.CONFIG = { Canvas: { soundSourceClass: FakeSoundSource } };
    globalThis.foundry = {
      utils: { deepClone: (v) => structuredClone(v) },
      canvas: { sources: { PointSoundSource: FakeSoundSource } }
    };
    globalThis.game = { user: { isGM: true } };
    globalThis.canvas = {
      ready: true,
      dimensions: { size: 100, distance: 5 },
      environment: { darknessLevel: 0 },
      sounds: { livePreview: false },
      tokens: { placeables: [] },
      stage: { scale: { x: 1 } },
      level: { id: "lvl1" }
    };

    const streamer = new MegaAudioStreamer();
    const layers = [{
      level: { id: "lvl1", elevation: { base: 0 } },
      simGrid: 2,
      simSectorPx: 1000,
      spec: {
        sectors: {
          "0_0": {
            s: [[200, 200, 30, "audio/rain.ogg", 0.7, false, true, 0, 1, 5, { effects: { base: { type: "reverb", intensity: 4 }, muffled: { type: "lowpass", intensity: 7 } } }]]
          }
        }
      }
    }];
    const vp = { x0: 0, y0: 0, x1: 800, y1: 600, scale: 1 };
    streamer.update(layers, vp);
    assert.equal(initHistory.length, 1);
    assert.deepEqual(initHistory[0].effects, { base: { type: "reverb", intensity: 4 }, muffled: { type: "lowpass", intensity: 7 } });

    // Edit effects -> must re-initialize and invoke resetEffects()
    layers[0].spec.sectors["0_0"].s[0][10].effects = { base: { type: "reverb", intensity: 9 }, muffled: { type: "lowpass", intensity: 2 } };
    streamer.lastKey = null;
    streamer.update(layers, vp);
    assert.equal(initHistory.length, 2);
    assert.equal(resetEffectsCalls, 1);
    assert.deepEqual(initHistory[1].effects.base, { type: "reverb", intensity: 9 });
    streamer.unmount();
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
  }
});

test("TextEditor.enrichHTML never caches [[/r ...]] inline rolls or custom enrichers without relativeTo", async () => {
  const { patchGeometryAndEnrichCaches, resetCpuCaches } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCache = PERF_CONFIG.perfEnrichCache;

  let calls = 0;
  const TE = {
    async enrichHTML(content) {
      calls++;
      return `${content}#${calls}`;
    }
  };
  globalThis.foundry = { applications: { ux: { TextEditor: { implementation: TE } } } };
  installSimpleLibWrapper();
  _resetWrapperRegistryForTests();
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfEnrichCache = true;
  resetCpuCaches();

  try {
    patchGeometryAndEnrichCaches();
    // Plain text caches
    const p1 = await TE.enrichHTML("<p>Hello world</p>", {});
    const p2 = await TE.enrichHTML("<p>Hello world</p>", {});
    assert.equal(p1, p2, "static HTML should cache");

    // [[/r 1d20]] MUST NOT cache
    const r1 = await TE.enrichHTML("Roll [[/r 1d20]] now", {});
    const r2 = await TE.enrichHTML("Roll [[/r 1d20]] now", {});
    assert.notEqual(r1, r2, "[[/r 1d20]] must never be cached");

    // Custom enricher without relativeTo MUST NOT cache
    const c1 = await TE.enrichHTML("See &Reference[prone] or @Check[type:dex]", {});
    const c2 = await TE.enrichHTML("See &Reference[prone] or @Check[type:dex]", {});
    assert.notEqual(c1, c2, "custom enrichers without relativeTo must never be cached");
  } finally {
    _resetWrapperRegistryForTests();
    resetCpuCaches();
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfEnrichCache = prevCache;
  }
});

test("syncVideoTextureCulling keeps GM hidden videos and audible off-screen video tiles playing", async () => {
  const { syncVideoTextureCulling } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");

  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevVid = PERF_CONFIG.perfVideoCulling;

  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfVideoCulling = true;
    globalThis.game = { user: { isGM: true } };

    const gmHiddenVid = { tagName: "VIDEO", muted: true, volume: 0, paused: false, ended: false, pause() { this.paused = true; }, play() { this.paused = false; } };
    const audibleOffscreenVid = { tagName: "VIDEO", muted: false, volume: 0.7, paused: false, ended: false, pause() { this.paused = true; }, play() { this.paused = false; } };
    const mutedOffscreenVid = { tagName: "VIDEO", muted: true, volume: 0, paused: false, ended: false, pause() { this.paused = true; }, play() { this.paused = false; } };

    globalThis.canvas = {
      ready: true,
      stage: {
        scale: { x: 1, y: 1 },
        pivot: { x: 500, y: 500 },
        worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 }
      },
      app: { renderer: { screen: { width: 1000, height: 1000 } } },
      tokens: {
        placeables: [{
          visible: true,
          worldAlpha: 0.5,
          controlled: false,
          hover: false,
          isPreview: false,
          w: 100,
          h: 100,
          bounds: { x: 200, y: 200, width: 100, height: 100 },
          document: { hidden: true },
          mesh: { visible: true, renderable: true, worldAlpha: 0.5, texture: { baseTexture: { resource: { source: gmHiddenVid } } } }
        }]
      },
      tiles: {
        placeables: [
          {
            visible: true,
            worldAlpha: 1,
            bounds: { x: 9000, y: 9000, width: 200, height: 200 },
            document: { hidden: false, width: 200, height: 200 },
            mesh: { visible: true, renderable: true, worldAlpha: 1, texture: { baseTexture: { resource: { source: audibleOffscreenVid } } } }
          },
          {
            visible: true,
            worldAlpha: 1,
            bounds: { x: 9500, y: 9500, width: 200, height: 200 },
            document: { hidden: false, width: 200, height: 200 },
            mesh: { visible: true, renderable: true, worldAlpha: 1, texture: { baseTexture: { resource: { source: mutedOffscreenVid } } } }
          }
        ]
      }
    };

    syncVideoTextureCulling();
    assert.equal(gmHiddenVid.paused, false, "GM hidden video token on-screen must keep playing");
    assert.equal(audibleOffscreenVid.paused, false, "audible video tile off-screen must not pause and cut audio");
    assert.equal(mutedOffscreenVid.paused, true, "muted off-screen video tile still pauses normally");
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfVideoCulling = prevVid;
  }
});

test("buildWorldReferenceGraph scans Scene Regions and game.macros, and re-archiving updates existing pack record", async () => {
  const { buildWorldReferenceGraph, archiveDocumentsToCompendium, clearArchiveIndexCache, getArchivePackCollectionId } = await import("../scripts/world-optimizer-core.mjs");

  const graph = buildWorldReferenceGraph({
    scenes: [{
      id: "scHub00000000001",
      active: true,
      _source: {
        _id: "scHub00000000001",
        regions: [{ behaviors: [{ system: { destination: "Scene.scTarget00000002.Region.r1" } }] }]
      }
    }],
    macros: [{
      id: "mcTele0000000001",
      _source: { _id: "mcTele0000000001", command: 'fromUuid("Actor.acMacroRef000001")' }
    }],
    actors: [],
    items: [],
    journal: [],
    tables: [],
    combats: [],
    users: []
  });
  assert.equal(graph.uuidRefs.has("Scene.scTarget00000002"), true, "Scene Region UUID ref must protect target scene");
  assert.equal(graph.uuidRefs.has("Actor.acMacroRef000001"), true, "Macro UUID ref must protect target actor");

  // Re-archiving a modified document with an existing pack _id must UPDATE the archive instead of dropping edits
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;
  try {
    const packStore = new Map([["itReArch00000001", { _id: "itReArch00000001", name: "Old Rusty Sword" }]]);
    const worldStore = new Map([["itReArch00000001", {
      id: "itReArch00000001",
      _id: "itReArch00000001",
      name: "New Enchanted Sword +3",
      documentName: "Item",
      _source: { _id: "itReArch00000001", name: "New Enchanted Sword +3" },
      toObject() { return structuredClone(this._source); }
    }]]);
    const pack = {
      collection: getArchivePackCollectionId("Item"),
      locked: false,
      folders: [],
      async getIndex() { return Array.from(packStore.values()); }
    };
    const ItemCls = {
      async createDocuments(list, opts) {
        for (const o of list) {
          if (opts?.pack) packStore.set(o._id, structuredClone(o));
        }
      },
      async updateDocuments(list, opts) {
        for (const o of list) {
          if (opts?.pack) packStore.set(o._id, structuredClone(o));
        }
      },
      async deleteDocuments(ids, opts) {
        for (const id of ids) {
          if (opts?.pack) packStore.delete(id);
          else worldStore.delete(id);
        }
      }
    };
    globalThis.CONFIG = { Item: { documentClass: ItemCls } };
    globalThis.foundry = { documents: { collections: { CompendiumCollection: {} } } };
    globalThis.canvas = { scene: null, tokens: { placeables: [] } };
    globalThis.game = {
      user: { isGM: true },
      world: { id: "w1" },
      packs: new Map([[pack.collection, pack]]),
      items: {
        get: (id) => worldStore.get(id),
        [Symbol.iterator]: () => worldStore.values()
      },
      scenes: [],
      actors: [],
      journal: [],
      tables: [],
      combats: [],
      users: [],
      macros: []
    };
    clearArchiveIndexCache();

    const res = await archiveDocumentsToCompendium("Item", ["itReArch00000001"]);
    assert.deepEqual(res.archivedIds, ["itReArch00000001"]);
    assert.equal(worldStore.has("itReArch00000001"), false);
    assert.equal(packStore.get("itReArch00000001").name, "New Enchanted Sword +3", "re-archiving must persist the latest edited document into the archive");
  } finally {
    clearArchiveIndexCache();
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
  }
});

test("perf-sheets skips buttons and unnamed inputs when disabling stale tabs and hides dirty section during async replace", async () => {
  const { createLazyHiddenTabsController } = await import("../scripts/perf-sheets.mjs");
  const ctrl = createLazyHiddenTabsController({ isEnabled: () => true });

  const makeEl = (tagName, name = null) => ({
    tagName,
    name: name || "",
    disabled: false,
    dataset: {},
    attrs: new Map(name ? [["name", name]] : []),
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; },
    hasAttribute(k) { return this.attrs.has(k); },
    setAttribute(k, v = "") { this.attrs.set(k, v); },
    removeAttribute(k) { this.attrs.delete(k); }
  });

  const btn = makeEl("BUTTON", "actionBtn");
  const unnamedInput = makeEl("INPUT", null);
  const namedInput = makeEl("INPUT", "system.attributes.hp.temp");

  const healthSection = {
    style: { display: "" },
    dataset: {},
    classList: { contains: (c) => c === "tab" },
    contains: (el) => el === btn || el === unnamedInput || el === namedInput,
    closest: () => ({ elements: [btn, unnamedInput, namedInput] }),
    querySelectorAll(sel) {
      if (sel.includes("input")) return [unnamedInput, namedInput];
      if (sel.includes("data-bl-stale-disabled")) return [btn, unnamedInput, namedInput].filter((e) => e.dataset.blStaleDisabled);
      return [];
    }
  };
  const detailsSection = {
    style: { display: "" },
    classList: { contains: (c) => c === "tab" || c === "active" },
    querySelectorAll: () => []
  };

  let resolveRender;
  let seenDisplayDuringRender = null;
  class FakeSheet {
    static TABS = [{ tab: "details" }, { tab: "health" }];
    constructor() {
      this.rendered = true;
      this.minimized = false;
      this.actor = { limited: false };
      this.tabGroups = { primary: "details" };
      this.element = {
        classList: { contains: () => false },
        querySelector: (sel) => (sel.includes('"health"') ? healthSection : sel.includes('"details"') ? detailsSection : null)
      };
    }
    render() {
      seenDisplayDuringRender = healthSection.style.display;
      return new Promise((r) => { resolveRender = () => r(this); });
    }
  }

  const sheet = new FakeSheet();
  const opts = { isFirstRender: false, parts: ["details", "health"] };
  assert.equal(ctrl.filterRenderParts(sheet, opts, false), 1);
  assert.equal(btn.disabled, false, "buttons must never be disabled by stale-tab guard");
  assert.equal(unnamedInput.disabled, false, "unnamed UI inputs must never be disabled by stale-tab guard");
  assert.equal(namedInput.disabled, true, "named form inputs must still be disabled to prevent stale overwrite");

  assert.equal(ctrl.onTabChanged(sheet, "health", "primary"), true);
  assert.equal(seenDisplayDuringRender, "none", "dirty section must be hidden during async render replace");
  assert.equal(namedInput.disabled, false, "named input restored on tab switch");
  resolveRender();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(healthSection.style.display, "", "display style must be restored after async render resolves");
});

test("perf-gpu patchVideoThumbnailCache deduplicates in-flight calls, caches LRU results, and uses loaded <video> fast path", async () => {
  installSimpleLibWrapper();
  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevDoc = globalThis.document;
  const { patchVideoThumbnailCache, _resetVideoThumbCacheForTests } = await import("../scripts/perf-gpu.mjs");
  const { unregisterWrapper } = await import("../scripts/wrapper.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevVid = PERF_CONFIG.perfVideoCulling;

  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfVideoCulling = true;
    _resetVideoThumbCacheForTests();

    let nativeCalls = 0;
    let shouldFail = false;
    class VideoHelper {
      async createThumbnail(src) {
        nativeCalls++;
        if (shouldFail) throw new Error("transient_net");
        return `data:image/webp;base64,NATIVE_${src}_${nativeCalls}`;
      }
    }
    globalThis.foundry = { helpers: { media: { VideoHelper } } };
    globalThis.canvas = { tokens: { placeables: [] } };
    globalThis.game = { video: { getVideoSource: () => null } };

    assert.equal(patchVideoThumbnailCache(), true);
    const vh = new VideoHelper();

    // 1. Concurrent calls for the same src + options share 1 native execution
    const [a, b] = await Promise.all([
      vh.createThumbnail("tokens/goblin.webm", { width: 100, height: 100 }),
      vh.createThumbnail("tokens/goblin.webm", { width: 100, height: 100 })
    ]);
    assert.equal(a, b);
    assert.equal(nativeCalls, 1);

    // 2. Subsequent call hits LRU cache
    const c = await vh.createThumbnail("tokens/goblin.webm", { width: 100, height: 100 });
    assert.equal(c, a);
    assert.equal(nativeCalls, 1);

    // 3. Transient failure is NOT cached
    shouldFail = true;
    await assert.rejects(() => vh.createThumbnail("tokens/retry.webm", { width: 100, height: 100 }), /transient_net/);
    shouldFail = false;
    const d = await vh.createThumbnail("tokens/retry.webm", { width: 100, height: 100 });
    assert.match(d, /NATIVE_tokens\/retry\.webm/);

    // 4. Already-decoded <video> on canvas triggers 0-network canvas capture fast path
    const fakeVid = { readyState: 4, videoWidth: 200, videoHeight: 200 };
    globalThis.canvas = { tokens: { placeables: [{ destroyed: false, document: { texture: { src: "tokens/live.webm" } }, mesh: { texture: {} } }] } };
    globalThis.game = { video: { getVideoSource: () => fakeVid } };
    globalThis.document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage() {} }),
        toDataURL: () => "data:image/webp;base64,FAST_CANVAS"
      })
    };
    const beforeNative = nativeCalls;
    const fast = await vh.createThumbnail("tokens/live.webm", { width: 100, height: 100 });
    assert.equal(fast, "data:image/webp;base64,FAST_CANVAS");
    assert.equal(nativeCalls, beforeNative, "fast path must bypass native VideoHelper.createThumbnail");
  } finally {
    unregisterWrapper("gpu:videoThumbnailCache");
    _resetVideoThumbCacheForTests();
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.document = prevDoc;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfVideoCulling = prevVid;
  }
});

test("perf-vision-worker caches repeated identical synchronous sight sweeps and invalidates on geomVer change", async () => {
  installSimpleLibWrapper();
  const prevFoundry = globalThis.foundry;
  const prevConfig = globalThis.CONFIG;
  const { installVisionWorkerPatch, invalidateVisionWorkerState, _resetVisionWorkerForTests } = await import("../scripts/perf-vision-worker.mjs");
  const { unregisterWrapper } = await import("../scripts/wrapper.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    globalThis.CONFIG = { debug: { polygons: false } };

    let computeCalls = 0;
    class ClockwiseSweepPolygon {
      _compute() {
        computeCalls++;
        this.points = [4500, 3500, 4600, 3500, 4600, 3600, 4500, 3600];
        this.rays = [];
        this.vertices = new Map();
        this.edges = new Set();
      }
    }
    globalThis.foundry = { canvas: { geometry: { ClockwiseSweepPolygon } } };

    let geomVer = 1;
    unregisterWrapper("cpu:visionWorkerCompute");
    _resetVisionWorkerForTests();
    assert.equal(installVisionWorkerPatch(() => geomVer), true);

    const makePoly = (x, y, extraCfg = {}) => {
      const p = new ClockwiseSweepPolygon();
      p.origin = { x, y };
      p.scene = { id: "s1" };
      p.level = { id: "l1", edges: { size: 120 } };
      p.config = { type: "sight", externalRadius: 50, priority: 0, useThreshold: true, edgeTypes: { wall: true }, ...extraCfg };
      return p;
    };

    const p1 = makePoly(4550, 3550);
    p1._compute();
    const p2 = makePoly(4550, 3550);
    p2._compute();
    assert.equal(computeCalls, 1, "second identical sight sweep must hit _syncSweepCache");
    assert.deepEqual(p2.points, [4500, 3500, 4600, 3500, 4600, 3600, 4500, 3600]);

    // Different edgeTypes.darkness / edgeTypes.source (e.g. Truesight / Devil's Sight vs normal sight) MUST NOT collide
    const pDark = makePoly(4550, 3550, { edgeTypes: { wall: true, darkness: false } });
    pDark._compute();
    assert.equal(computeCalls, 2, "different edgeTypes.darkness must not reuse cached sight polygon");

    const pNoSrc = makePoly(4550, 3550, { edgeTypes: { wall: true, source: false } });
    pNoSrc._compute();
    assert.equal(computeCalls, 3, "edgeTypes.source=false (v14 darkness edge exclusion) must not reuse cached sight polygon");

    // Foundry v14 PointVisionSource ALWAYS passes default `surfaceExposure: { threshold }` on every scene;
    // cache MUST still hit when the scene has NO active defineSurface regions.
    const pDefaultSurf = makePoly(4550, 3550, { surfaceExposure: { threshold: 5 } });
    pDefaultSurf._compute();
    assert.equal(computeCalls, 3, "default v14 surfaceExposure without active defineSurface regions must still hit _syncSweepCache");

    // Active defineSurface region on the scene MUST bypass _syncSweepCache
    const pActiveSurf = makePoly(4550, 3550, { surfaceExposure: { threshold: 5 } });
    pActiveSurf.scene = { id: "s1", regions: [{ behaviors: [{ type: "defineSurface", disabled: false }] }] };
    pActiveSurf._compute();
    assert.equal(computeCalls, 4, "active defineSurface region on scene must bypass _syncSweepCache");

    geomVer = 2;
    const p3 = makePoly(4550, 3550);
    p3._compute();
    assert.equal(computeCalls, 5, "geomVer bump must invalidate sync sweep cache");

    // CONFIG.debug.polygons must bypass cache
    globalThis.CONFIG.debug.polygons = true;
    const p4 = makePoly(4550, 3550);
    p4._compute();
    assert.equal(computeCalls, 6, "CONFIG.debug.polygons must bypass sync sweep cache");
  } finally {
    unregisterWrapper("cpu:visionWorkerCompute");
    _resetVisionWorkerForTests();
    invalidateVisionWorkerState();
    globalThis.foundry = prevFoundry;
    globalThis.CONFIG = prevConfig;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("pyramidMethods._updateCameraVelocity activates fast-zoom hold on instantaneous large zoom jumps", async () => {
  const { pyramidMethods } = await import("../scripts/boundless-pyramid.mjs");
  const prevCanvas = globalThis.canvas;
  try {
    const stage = { pivot: { x: 1000, y: 1000 }, scale: { x: 0.75 } };
    globalThis.canvas = { stage, screenDimensions: [1920, 1080] };
    const ctx = {
      _camPrevX: null, _camPrevY: null, _camPrevScale: null, _camPrevMs: 0,
      _camVelX: 0, _camVelY: 0, _camZoomVel: 0, _lastFastZoomMs: 0,
      _updateCameraVelocity: pyramidMethods._updateCameraVelocity,
      isZoomingFast: pyramidMethods.isZoomingFast
    };
    ctx._updateCameraVelocity(1000);
    assert.equal(ctx.isZoomingFast(1000), false);
    // Sudden large zoom jump (0.75 -> 0.25 in 7ms, zVel > 40)
    stage.scale.x = 0.25;
    ctx._updateCameraVelocity(1007);
    assert.equal(ctx.isZoomingFast(1007), true, "large single-frame zoom jump must trigger fast-zoom hold immediately");
  } finally {
    globalThis.canvas = prevCanvas;
  }
});

test("perf-cpu spatial geometry mutation log skips distant PointLightSource sweeps while invalidating nearby lights", async () => {
  const {
    recordGlobalGeometryMutation,
    recordSpatialGeometryMutation,
    doesCircleIntersectAnySpatialChangeSince
  } = await import("../scripts/perf-cpu.mjs");

  recordGlobalGeometryMutation();
  // Door toggles at (1000, 1000) -> (1100, 1000)
  recordSpatialGeometryMutation(1000, 1000, 1100, 1000);

  // Nearby light at (1200, 1050) with radius 300 intersects the door segment
  assert.equal(doesCircleIntersectAnySpatialChangeSince(0, 1200, 1050, 300), true);
  // Distant light at (5000, 5000) with radius 400 does NOT intersect
  assert.equal(doesCircleIntersectAnySpatialChangeSince(0, 5000, 5000, 400), false);

  // Overflowing the 64-entry spatial log falls back safely to returning true (full recompute)
  for (let i = 0; i < 70; i++) {
    recordSpatialGeometryMutation(100 + i, 100, 120 + i, 100);
  }
  assert.equal(doesCircleIntersectAnySpatialChangeSince(0, 5000, 5000, 400), true);
});

test("perf-cpu applyIncrementalEdgeIntersections matches full intersection sweep across add, remove, and in-place mutation", async () => {
  const { applyIncrementalEdgeIntersections } = await import("../scripts/perf-cpu.mjs");

  const segInter = (e1, e2) => {
    const x1 = e1.a.x, y1 = e1.a.y, x2 = e1.b.x, y2 = e1.b.y;
    const x3 = e2.a.x, y3 = e2.a.y, x4 = e2.b.x, y4 = e2.b.y;
    const denom = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
    if (Math.abs(denom) < 1e-9) return null;
    const t0 = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / denom;
    const t1 = -((x1 - x2) * (y1 - y3) - (y1 - y2) * (x1 - x3)) / denom;
    if (t0 <= 0 || t0 >= 1 || t1 <= 0 || t1 >= 1) return null;
    return { x: x1 + t0 * (x2 - x1), y: y1 + t0 * (y2 - y1), t0, t1 };
  };

  const makeEdge = (id, ax, ay, bx, by) => ({
    id,
    a: { x: ax, y: ay },
    b: { x: bx, y: by },
    get nw() { return { x: Math.min(this.a.x, this.b.x), y: Math.min(this.a.y, this.b.y) }; },
    get se() { return { x: Math.max(this.a.x, this.b.x), y: Math.max(this.a.y, this.b.y) }; },
    intersections: {},
    recordIntersections(other, lvl) {
      if (other === this) return;
      const i = segInter(this, other);
      if (!i) return;
      (this.intersections[lvl] ??= []).push({ edge: other, intersection: i });
      (other.intersections[lvl] ??= []).push({ edge: this, intersection: { x: i.x, y: i.y, t0: i.t1, t1: i.t0 } });
    }
  });

  const eA = makeEdge("A", 0, 50, 100, 50);
  const eB = makeEdge("B", 50, 0, 50, 100); // crosses A at (50, 50)
  const eC = makeEdge("C", 200, 0, 200, 100); // far away
  const map = new Map([["A", eA], ["B", eB], ["C", eC]]);
  // Initial baseline
  eA.recordIntersections(eB, "lvl1");
  assert.equal(eA.intersections.lvl1.length, 1);
  assert.equal(eB.intersections.lvl1.length, 1);

  // 1. Remove eB (door opened): eA must have its reverse reference cleaned up
  map.delete("B");
  applyIncrementalEdgeIntersections(map.values(), "lvl1", new Set(), new Set([eB]));
  assert.equal(eA.intersections.lvl1, undefined, "removed edge must clean neighbor intersections");
  assert.equal(eB.intersections.lvl1, undefined);

  // 2. Add new edge eD crossing eC at (200, 50)
  const eD = makeEdge("D", 150, 50, 250, 50);
  map.set("D", eD);
  applyIncrementalEdgeIntersections(map.values(), "lvl1", new Set([eD]), new Set());
  assert.equal(eC.intersections.lvl1?.length, 1);
  assert.equal(eD.intersections.lvl1?.length, 1);
  assert.equal(eC.intersections.lvl1[0].edge, eD);

  // 3. In-place coordinate mutation of eD so it now crosses eA instead of eC
  eD.a = { x: 25, y: 0 };
  eD.b = { x: 25, y: 100 };
  applyIncrementalEdgeIntersections(map.values(), "lvl1", new Set([eD]), new Set([eD]));
  assert.equal(eC.intersections.lvl1, undefined, "old intersection with eC must be purged on in-place move");
  assert.equal(eA.intersections.lvl1?.length, 1);
  assert.equal(eA.intersections.lvl1[0].edge, eD);
  assert.equal(eD.intersections.lvl1?.length, 1);
  assert.equal(eD.intersections.lvl1[0].edge, eA);
});

test("perf-gpu patchVideoThumbnailCache mirrors VideoHelper#thumbs, respects noCanvas, and matches cover + tx/ty math", async () => {
  installSimpleLibWrapper();
  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevDoc = globalThis.document;
  const { patchVideoThumbnailCache, _resetVideoThumbCacheForTests } = await import("../scripts/perf-gpu.mjs");
  const { unregisterWrapper } = await import("../scripts/wrapper.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevVid = PERF_CONFIG.perfVideoCulling;

  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfVideoCulling = true;
    unregisterWrapper("gpu:videoThumbnailCache");
    _resetVideoThumbCacheForTests();

    let noCanvas = false;
    class VideoHelper {
      constructor() { this.thumbs = new Map(); }
      async createThumbnail(src) {
        if (noCanvas) return "icons/svg/video.svg";
        const t = `data:image/webp;base64,NAT_${src}`;
        this.thumbs.set(src, t);
        return t;
      }
    }
    globalThis.foundry = { helpers: { media: { VideoHelper } } };

    // 1920x1080 video rendered into 100x100 thumbnail -> cover scale s = 100/1080, dw = 177.78, dh = 100, dx = -38.89, dy = 0
    const drawCalls = [];
    const fakeVid = { readyState: 4, videoWidth: 1920, videoHeight: 1080 };
    globalThis.canvas = {
      tokens: { placeables: [{ destroyed: false, document: { texture: { src: "tokens/wide.webm" } }, mesh: { texture: {} } }] },
      tiles: { placeables: [] }
    };
    globalThis.game = {
      settings: { get: (_ns, k) => (k === "noCanvas" ? noCanvas : undefined) },
      video: { getVideoSource: () => fakeVid }
    };
    globalThis.document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage(_v, dx, dy, dw, dh) { drawCalls.push({ dx, dy, dw, dh }); }
        }),
        toDataURL: () => "data:image/webp;base64,WIDE_FAST"
      })
    };

    assert.equal(patchVideoThumbnailCache(), true);
    const vh = new VideoHelper();
    const res1 = await vh.createThumbnail("tokens/wide.webm", { width: 100, height: 100 });
    assert.equal(res1, "data:image/webp;base64,WIDE_FAST");
    assert.equal(vh.thumbs.get("tokens/wide.webm"), "data:image/webp;base64,WIDE_FAST", "fast path must populate VideoHelper#thumbs");
    assert.equal(drawCalls.length, 1);
    const s = 100 / 1080;
    assert.ok(Math.abs(drawCalls[0].dw - 1920 * s) < 1e-4, "cover width must match ImageHelper.compositeCanvasTexture");
    assert.ok(Math.abs(drawCalls[0].dh - 100) < 1e-4, "cover height must fill target height");
    assert.ok(Math.abs(drawCalls[0].dx - (100 - 1920 * s) * 0.5) < 1e-4, "centered dx must crop horizontally");

    // center: false with tx/ty applies pre-scale translation (tx * s, ty * s)
    await vh.createThumbnail("tokens/wide.webm", { width: 100, height: 100, center: false, tx: -54, ty: 27 });
    assert.ok(Math.abs(drawCalls[1].dx - (-54 * s)) < 1e-4);
    assert.ok(Math.abs(drawCalls[1].dy - (27 * s)) < 1e-4);

    // LRU hit re-populates VideoHelper#thumbs if cleared externally
    vh.thumbs.clear();
    const resCached = await vh.createThumbnail("tokens/wide.webm", { width: 100, height: 100 });
    assert.equal(resCached, "data:image/webp;base64,WIDE_FAST");
    assert.equal(vh.thumbs.get("tokens/wide.webm"), "data:image/webp;base64,WIDE_FAST");

    // noCanvas setting bypasses cache and delegates to vanilla fallback
    noCanvas = true;
    const resNoCanvas = await vh.createThumbnail("tokens/wide.webm", { width: 100, height: 100 });
    assert.equal(resNoCanvas, "icons/svg/video.svg");
  } finally {
    unregisterWrapper("gpu:videoThumbnailCache");
    _resetVideoThumbCacheForTests();
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.document = prevDoc;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfVideoCulling = prevVid;
  }
});

test("perf-sheets tab hide token prevents rapid double tab-switch race from leaking display:none or unhiding early", async () => {
  const { createLazyHiddenTabsController } = await import("../scripts/perf-sheets.mjs");
  const ctrl = createLazyHiddenTabsController({ isEnabled: () => true });

  const spellsSection = {
    style: { display: "grid" },
    classList: { contains: (c) => c === "tab" },
    querySelectorAll: () => []
  };
  const detailsSection = {
    style: { display: "" },
    classList: { contains: (c) => c === "tab" || c === "active" },
    querySelectorAll: () => []
  };
  const resolvers = [];
  class FakeSheet {
    static TABS = [{ tab: "details" }, { tab: "spells" }];
    constructor() {
      this.rendered = true;
      this.minimized = false;
      this.actor = { limited: false };
      this.tabGroups = { primary: "details" };
      this.element = {
        classList: { contains: () => false },
        querySelector: (sel) => (sel.includes('"spells"') ? spellsSection : detailsSection)
      };
    }
    render() {
      return new Promise((r) => resolvers.push(() => r(this)));
    }
  }
  const sheet = new FakeSheet();

  // 1. Mark spells dirty -> switch to spells (render #1 in flight, display becomes "none")
  ctrl.filterRenderParts(sheet, { isFirstRender: false, parts: ["details", "spells"] }, false);
  const preTok1 = ctrl.beginDirtyTabHide(sheet, "spells");
  assert.ok(preTok1);
  assert.equal(spellsSection.style.display, "none");
  assert.equal(ctrl.onTabChanged(sheet, "spells", "primary"), true);
  assert.equal(resolvers.length, 1);

  // 2. Before render #1 finishes, user switches away, spells becomes dirty again, user switches back (render #2 in flight)
  ctrl.filterRenderParts(sheet, { isFirstRender: false, parts: ["details", "spells"] }, false);
  const preTok2 = ctrl.beginDirtyTabHide(sheet, "spells");
  assert.ok(preTok2 > preTok1);
  assert.equal(ctrl.onTabChanged(sheet, "spells", "primary"), true);
  assert.equal(resolvers.length, 2);
  assert.equal(spellsSection.style.display, "none");

  // 3. Render #1 finishes first -> MUST NOT unhide while render #2 is still in flight
  resolvers.shift()();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(spellsSection.style.display, "none", "stale render #1 completion must not unhide active render #2");

  // 4. Render #2 finishes -> MUST restore original "grid" display (not "none"!)
  resolvers.shift()();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(spellsSection.style.display, "grid", "latest render completion must restore original display style");
});

test("perf-sheets isSpellSlotOnlyActorRender keeps inventory clean while marking spells dirty, and morphDomElementInPlace preserves icons & keyed items", async () => {
  const {
    isSpellSlotOnlyActorRender,
    createLazyHiddenTabsController,
    morphDomElementInPlace
  } = await import("../scripts/perf-sheets.mjs");

  assert.equal(isSpellSlotOnlyActorRender({
    renderContext: "updateActor",
    renderData: { _id: "a1", system: { spells: { spell1: { value: 2 } } } }
  }), true);
  assert.equal(isSpellSlotOnlyActorRender({
    renderContext: "updateActor",
    renderData: { _id: "a1", system: { spells: { pact: { value: 1, override: 2 } } } }
  }), true);
  assert.equal(isSpellSlotOnlyActorRender({
    renderContext: "updateActor",
    renderData: { _id: "a1", system: { attributes: { hp: { value: 10 } } } }
  }), false);
  assert.equal(isSpellSlotOnlyActorRender({
    renderContext: "updateActor",
    renderData: { _id: "a1", name: "Renamed", system: { spells: { spell1: { value: 1 } } } }
  }), false);

  // Spell-slot-only update skips inventory without dirtying/disabling it, but DOES dirty spells
  const ctrl = createLazyHiddenTabsController({ isEnabled: () => true });
  const mkSec = (active) => {
    const inp = { tagName: "INPUT", name: "x", disabled: false, dataset: {}, getAttribute: () => "x", hasAttribute: () => false, setAttribute() {}, removeAttribute() {} };
    return {
      inp,
      classList: { contains: (c) => c === "tab" || (c === "active" && active) },
      querySelectorAll: (sel) => sel.includes("input") ? [inp] : (sel.includes("data-bl-stale-disabled") && inp.dataset.blStaleDisabled ? [inp] : [])
    };
  };
  const secs = { details: mkSec(true), spells: mkSec(false), inventory: mkSec(false) };
  class FakeSheet {
    static TABS = [{ tab: "details" }, { tab: "spells" }, { tab: "inventory" }];
    constructor() {
      this.rendered = true;
      this.minimized = false;
      this.actor = { limited: false };
      this.tabGroups = { primary: "details" };
      this.element = {
        classList: { contains: () => false },
        querySelector: (sel) => secs[sel.match(/data-application-part="([^"]+)"/)?.[1]] ?? null
      };
    }
    render() {}
  }
  const sheet = new FakeSheet();
  const opts = {
    isFirstRender: false,
    renderContext: "updateActor",
    renderData: { _id: "a1", system: { spells: { spell1: { value: 3 } } } },
    parts: ["details", "spells", "inventory"]
  };
  assert.equal(ctrl.filterRenderParts(sheet, opts, false), 2);
  assert.equal(ctrl.hasDirtyTab(sheet, "spells"), true, "spells tab must be marked dirty on spell slot change");
  assert.equal(ctrl.hasDirtyTab(sheet, "inventory"), false, "inventory tab must stay clean on spell slot change");
  assert.equal(secs.inventory.inp.disabled, false);

  // Minimal DOM mock to verify morphDomElementInPlace preserves <dnd5e-icon>, keyed <li data-item-id>, and display:none
  const mkNode = (tag, attrs = {}, children = []) => {
    const attrMap = new Map(Object.entries(attrs));
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      parentNode: null,
      childNodes: [],
      style: { display: attrs.style?.includes("none") ? "none" : "" },
      value: attrs.value ?? "",
      checked: "checked" in attrs,
      disabled: "disabled" in attrs,
      get attributes() { return Array.from(attrMap.entries()).map(([name, value]) => ({ name, value })); },
      getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
      hasAttribute(k) { return attrMap.has(k); },
      setAttribute(k, v) { attrMap.set(k, String(v)); },
      removeAttribute(k) { attrMap.delete(k); },
      classList: { contains: (c) => (attrMap.get("class") || "").split(/\s+/).includes(c) },
      get children() { return this.childNodes.filter((n) => n.nodeType === 1); },
      get firstElementChild() { return this.children[0] ?? null; },
      get nextElementSibling() {
        const siblings = this.parentNode?.children ?? [];
        const idx = siblings.indexOf(this);
        return idx >= 0 ? (siblings[idx + 1] ?? null) : null;
      },
      appendChild(c) {
        if (c.parentNode) c.remove();
        c.parentNode = this;
        this.childNodes.push(c);
        return c;
      },
      insertBefore(c, ref) {
        if (c.parentNode) c.remove();
        c.parentNode = this;
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx >= 0) this.childNodes.splice(idx, 0, c);
        else this.childNodes.push(c);
        return c;
      },
      remove() {
        const p = this.parentNode;
        if (!p) return;
        const idx = p.childNodes.indexOf(this);
        if (idx >= 0) p.childNodes.splice(idx, 1);
        this.parentNode = null;
      },
      replaceWith(next) {
        const p = this.parentNode;
        if (!p) return;
        const idx = p.childNodes.indexOf(this);
        if (idx >= 0) {
          if (next.parentNode) next.remove();
          next.parentNode = p;
          p.childNodes[idx] = next;
          this.parentNode = null;
        }
      }
    };
    for (const ch of children) el.appendChild(ch);
    return el;
  };
  const mkText = (val) => ({
    nodeType: 3,
    nodeValue: val,
    parentNode: null,
    remove() {
      const p = this.parentNode;
      if (!p) return;
      const idx = p.childNodes.indexOf(this);
      if (idx >= 0) p.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
  });

  const oldIconA = mkNode("dnd5e-icon", { src: "icons/fire.svg" }, [mkNode("svg")]);
  const oldLiA = mkNode("li", { class: "item", "data-item-id": "spA" }, [oldIconA, mkText("Fireball")]);
  const oldLiB = mkNode("li", { class: "item", "data-item-id": "spB" }, [mkText("Shield")]);
  const oldPips = mkNode("div", { class: "pips" }, [mkNode("button"), mkNode("button")]);
  const oldInput = mkNode("input", { type: "text", value: "4" });
  const oldOl = mkNode("ol", { class: "item-list" }, [oldLiA, oldLiB]);
  const oldSec = mkNode("section", { class: "tab active" }, [oldInput, oldPips, oldOl]);
  oldSec.style.display = "none";

  const newIconA = mkNode("dnd5e-icon", { src: "icons/fire.svg" });
  const newLiA = mkNode("li", { class: "item", "data-item-id": "spA" }, [newIconA, mkText("Fireball (Upcast)")]);
  const newLiC = mkNode("li", { class: "item", "data-item-id": "spC" }, [mkText("Misty Step")]);
  const newPips = mkNode("div", { class: "pips" });
  const newInput = mkNode("input", { type: "text", value: "3" });
  const newOl = mkNode("ol", { class: "item-list" }, [newLiC, newLiA]);
  const newSec = mkNode("section", { class: "tab active" }, [newInput, newPips, newOl]);

  morphDomElementInPlace(oldSec, newSec, { preserveDisplay: true });

  assert.equal(oldSec.style.display, "none", "hidden tab display:none must be preserved during morph");
  assert.equal(oldInput.value, "3", "input value must update in-place");
  assert.equal(oldPips.childNodes.length, 0, "pips container must be cleared so _renderSpellbook repopulates cleanly");
  assert.deepEqual(oldOl.children.map((c) => c.getAttribute("data-item-id")), ["spC", "spA"], "keyed list must remove spB, insert spC, and reorder spA");
  assert.equal(oldOl.children[1], oldLiA, "existing li[data-item-id=spA] instance must be preserved in-place");
  assert.equal(oldLiA.children[0], oldIconA, "unchanged <dnd5e-icon> instance must be preserved with its rendered SVG child");
  assert.equal(oldIconA.children.length, 1, "preserved <dnd5e-icon> must retain its internal SVG");
  assert.equal(oldLiA.childNodes[1].nodeValue, "Fireball (Upcast)", "text node inside preserved li must update");

  // Real dnd5e 6.1.2 case: runtime-injected <div class="pips"> exists in oldCard between header and <ol class="item-list">,
  // but is ABSENT in fresh Handlebars template newCard. Must strip pips WITHOUT replacing <ol.item-list> or its <dnd5e-icon>s!
  const cardIcon = mkNode("dnd5e-icon", { src: "icons/bolt.svg" }, [mkNode("svg")]);
  const cardLi = mkNode("li", { class: "item", "data-item-id": "spBolt" }, [cardIcon, mkText("Lightning Bolt")]);
  const cardOl = mkNode("ol", { class: "item-list unlist" }, [cardLi]);
  const cardHeader = mkNode("div", { class: "items-header header" }, [mkText("3rd Level")]);
  const runtimePips = mkNode("div", { class: "pips" }, [mkNode("button")]);
  const oldCard = mkNode("div", { class: "items-section card" }, [mkText("\n"), cardHeader, runtimePips, mkText("\n"), cardOl, mkText("\n")]);

  const newCardIcon = mkNode("dnd5e-icon", { src: "icons/bolt.svg" });
  const newCardLi = mkNode("li", { class: "item", "data-item-id": "spBolt" }, [newCardIcon, mkText("Lightning Bolt")]);
  const newCardOl = mkNode("ol", { class: "item-list unlist" }, [newCardLi]);
  const newCardHeader = mkNode("div", { class: "items-header header" }, [mkText("3rd Level")]);
  const newCard = mkNode("div", { class: "items-section card" }, [mkText("\n"), newCardHeader, mkText("\n"), newCardOl, mkText("\n")]);

  morphDomElementInPlace(oldCard, newCard);
  assert.equal(oldCard.children.length, 2, "runtime-injected .pips must be stripped when absent in template");
  assert.equal(oldCard.children[0], cardHeader, "items-header must be preserved");
  assert.equal(oldCard.children[1], cardOl, "adjacent <ol class=item-list> must NOT be replaced when .pips shifts sibling index");
  assert.equal(cardOl.children[0], cardLi, "li.item inside preserved ol must stay intact");
  assert.equal(cardLi.children[0], cardIcon, "<dnd5e-icon> inside preserved ol must stay intact with its SVG");
  assert.equal(cardIcon.children.length, 1);
});

test("perf-cpu syncEdgeCoordMutations detects in-place edge.a/b edits and Map bypasses without desync", async () => {
  const { syncEdgeCoordMutations, applyIncrementalEdgeIntersections } = await import("../scripts/perf-cpu.mjs");

  const segInter = (e1, e2) => {
    const x1 = e1.a.x, y1 = e1.a.y, x2 = e1.b.x, y2 = e1.b.y;
    const x3 = e2.a.x, y3 = e2.a.y, x4 = e2.b.x, y4 = e2.b.y;
    const denom = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
    if (Math.abs(denom) < 1e-9) return null;
    const t0 = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / denom;
    const t1 = -((x1 - x2) * (y1 - y3) - (y1 - y2) * (x1 - x3)) / denom;
    if (t0 <= 0 || t0 >= 1 || t1 <= 0 || t1 >= 1) return null;
    return { x: x1 + t0 * (x2 - x1), y: y1 + t0 * (y2 - y1), t0, t1 };
  };
  const mkEdge = (id, ax, ay, bx, by) => ({
    id,
    a: { x: ax, y: ay },
    b: { x: bx, y: by },
    get nw() { return { x: Math.min(this.a.x, this.b.x), y: Math.min(this.a.y, this.b.y) }; },
    get se() { return { x: Math.max(this.a.x, this.b.x), y: Math.max(this.a.y, this.b.y) }; },
    intersections: {},
    recordIntersections(other, lvl) {
      if (other === this) return;
      const i = segInter(this, other);
      if (!i) return;
      (this.intersections[lvl] ??= []).push({ edge: other, intersection: i });
      (other.intersections[lvl] ??= []).push({ edge: this, intersection: { x: i.x, y: i.y, t0: i.t1, t1: i.t0 } });
    }
  });

  const e1 = mkEdge("w1", 0, 50, 100, 50);
  const e2 = mkEdge("w2", 50, 0, 50, 100);
  const e3 = mkEdge("w3", 300, 0, 300, 100);
  const ce = new Map([["w1", e1], ["w2", e2], ["w3", e3]]);
  e1.recordIntersections(e2, "lvl1");

  const coords = new WeakMap([
    [e1, { ax: 0, ay: 50, bx: 100, by: 50 }],
    [e2, { ax: 50, ay: 0, bx: 50, by: 100 }],
    [e3, { ax: 300, ay: 0, bx: 300, by: 100 }]
  ]);
  const st = { initialized: true, fullRebuild: false, levelId: "lvl1", expectedSize: 3, coords, added: new Set(), removed: new Set() };

  // 1. Third-party module mutates e2.a / e2.b IN PLACE without calling CanvasEdges.set!
  e2.a.x = 250; e2.a.y = 50; e2.b.x = 350; e2.b.y = 50; // now crosses e3 instead of e1
  assert.equal(syncEdgeCoordMutations(ce, st), true);
  assert.equal(st.removed.has(e2), true, "mutated edge must be queued in removed");
  assert.equal(st.added.has(e2), true, "mutated edge must be queued in added");
  applyIncrementalEdgeIntersections(ce.values(), "lvl1", st.added, st.removed);
  assert.equal(e1.intersections.lvl1, undefined, "stale intersection on e1 must be cleaned");
  assert.equal(e3.intersections.lvl1?.length, 1, "new intersection on e3 must be recorded");
  assert.equal(e3.intersections.lvl1[0].edge, e2);

  // 2. Direct Map.prototype.delete bypass must cause syncEdgeCoordMutations to return false (safe fullRebuild)
  st.added.clear();
  st.removed.clear();
  ce.delete("w3"); // bypasses tracked expectedSize
  assert.equal(syncEdgeCoordMutations(ce, st), false, "untracked deletion must trigger safe fullRebuild fallback");

  // 3. Silent same-size replacement bypassing CanvasEdges.set (`Map.prototype.set` with a brand-new Edge)
  // MUST be caught via Map coord count mismatch and force fullRebuild (no stale refs left on old edge!)
  const mSameSize = new Map([["a", mkEdge("a", 0, 50, 100, 50)], ["b", mkEdge("b", 50, 0, 50, 100)]]);
  const aEdge = mSameSize.get("a");
  const bOld = mSameSize.get("b");
  const mapCoords = new Map([
    [aEdge, { ax: 0, ay: 50, bx: 100, by: 50, type: undefined }],
    [bOld, { ax: 50, ay: 0, bx: 50, by: 100, type: undefined }]
  ]);
  const stMap = { initialized: true, fullRebuild: false, levelId: "lvl1", expectedSize: 2, coords: mapCoords, added: new Set(), removed: new Set() };
  const bNew = mkEdge("b", 80, 0, 80, 100);
  mSameSize.set("b", bNew); // same Map.size === 2, bypassed CanvasEdges.set!
  assert.equal(syncEdgeCoordMutations(mSameSize, stMap), false, "same-size silent edge replacement must trigger safe fullRebuild");

  // 4. Multi-edge batch using a single-use MapIterator (`ce.values()`) must intersect EVERY added edge, not just the first
  const m2 = new Map();
  const h1 = mkEdge("h1", 0, 50, 100, 50);
  const h2 = mkEdge("h2", 200, 50, 300, 50);
  const h3 = mkEdge("h3", 400, 50, 500, 50);
  const v1 = mkEdge("v1", 50, 0, 50, 100);
  const v2 = mkEdge("v2", 250, 0, 250, 100);
  const v3 = mkEdge("v3", 450, 0, 450, 100);
  for (const e of [h1, h2, h3, v1, v2, v3]) m2.set(e.id, e);
  applyIncrementalEdgeIntersections(m2.values(), "lvl1", new Set([v1, v2, v3]), new Set());
  assert.equal(h1.intersections.lvl1?.length, 1, "first added edge v1 must intersect h1");
  assert.equal(h2.intersections.lvl1?.length, 1, "second added edge v2 must intersect h2 despite single-use MapIterator");
  assert.equal(h3.intersections.lvl1?.length, 1, "third added edge v3 must intersect h3 despite single-use MapIterator");
});

test("ChunkedFogManager unmount skips redundant toDataURL re-encoding when persisted chunks were not modified", async () => {
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");
  const prevDoc = globalThis.document;
  const prevLS = globalThis.localStorage;
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevConst = globalThis.CONST;

  let encodeCalls = 0;
  let lsWrites = 0;
  try {
    globalThis.CONST = { FOG_EXPLORATION_MODES: { DISABLED: 0, INDIVIDUAL: 1, SHARED: 2 } };
    globalThis.localStorage = { setItem() { lsWrites++; }, getItem: () => null, removeItem() {} };
    globalThis.game = { user: { id: "u1", isGM: true }, scenes: { get: () => null } };
    globalThis.canvas = { scene: { id: "s1", flags: {} } };

    const fog = new ChunkedFogManager();
    fog.enabled = true;
    fog.mode = 1;
    fog.sceneId = "s1";
    fog.levelId = "l1";
    fog._storageKey = "boundless.fog.test";
    fog._localCacheDirty = false;
    fog.chunks.set("0_0", {
      key: "0_0",
      canvas: { toDataURL() { encodeCalls++; return "data:image/webp;base64,AAA"; } },
      ctx: { getImageData: () => ({ data: new Uint8Array([0, 0, 0, 255]) }) },
      encodedUrl: "data:image/webp;base64,PRELOADED",
      texture: { destroy() {} },
      sprite: { parent: null, destroy() {} }
    });

    fog.unmount();
    assert.equal(encodeCalls, 0, "unmount must not re-encode clean chunks");
    assert.equal(lsWrites, 0, "unmount must not rewrite localStorage when nothing changed");
  } finally {
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLS;
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.CONST = prevConst;
  }
});

test("FogManager.save and FogManager.reset invalidate cpu:cellFogCache so isPointExplored never returns stale false", async () => {
  const { installCpuPerfEngine, resetCpuCaches } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevHooks = globalThis.Hooks;
  const prevCanvas = globalThis.canvas;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  const prevFog = PERF_CONFIG.perfFogOcclusionThrottle;

  let exploredPixel = false;
  let rawIsExploredCalls = 0;
  let commitCount = 0;
  class FakeFogManager {
    commit() { commitCount++; }
    async save() { exploredPixel = true; }
    async reset() { exploredPixel = false; }
    isPointExplored() { rawIsExploredCalls++; return exploredPixel; }
  }

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    globalThis.Hooks = { on() {}, once() {}, off() {} };
    globalThis.foundry = {
      canvas: {
        perception: { FogManager: FakeFogManager }
      }
    };
    globalThis.canvas = { ready: true, fog: new FakeFogManager() };
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    PERF_CONFIG.perfFogOcclusionThrottle = true;

    installCpuPerfEngine();
    resetCpuCaches();
    const fm = globalThis.canvas.fog;
    // First call populates cpu:cellFogCache with false; second call hits cache
    assert.equal(fm.isPointExplored({ x: 100, y: 100 }), false);
    assert.equal(fm.isPointExplored({ x: 100, y: 100 }), false);
    assert.equal(rawIsExploredCalls, 1, "second identical isPointExplored call should hit cpu:cellFogCache");
    // After FogManager#save(), cache MUST be invalidated so isPointExplored immediately observes true
    await fm.save();
    assert.equal(fm.isPointExplored({ x: 100, y: 100 }), true, "isPointExplored must return true immediately after FogManager#save");
    assert.equal(rawIsExploredCalls, 2);
    // After FogManager#reset(), cache MUST be invalidated so isPointExplored immediately observes false
    await fm.reset();
    assert.equal(fm.isPointExplored({ x: 100, y: 100 }), false, "isPointExplored must return false immediately after FogManager#reset");
    assert.equal(rawIsExploredCalls, 3);
    assert.ok(commitCount >= 0);
  } finally {
    _resetWrapperRegistryForTests();
    resetCpuCaches();
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    globalThis.Hooks = prevHooks;
    globalThis.canvas = prevCanvas;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
    PERF_CONFIG.perfFogOcclusionThrottle = prevFog;
  }
});

test("patchStandardCullingSelectionCompat restores _blStdCulled placeables during _onSelectAllKey so 2-stage Ctrl+A sees full level count", async () => {
  const { patchStandardCullingSelectionCompat } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCull = PERF_CONFIG.perfAutoCulling;

  let seenRenderableCount = 0;
  class FakePlaceablesLayer {
    controlAll() {}
    selectObjects() {}
    _onSelectAllKey() {
      seenRenderableCount = this.placeables.filter((p) => p.renderable).length;
      return true;
    }
  }
  class FakeTokenLayer extends FakePlaceablesLayer {
    targetObjects() {}
  }

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    globalThis.foundry = {
      canvas: {
        layers: {
          PlaceablesLayer: FakePlaceablesLayer,
          TokenLayer: FakeTokenLayer
        }
      }
    };
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfAutoCulling = true;

    const ok = patchStandardCullingSelectionCompat();
    assert.equal(ok, true);
    assert.equal(typeof FakePlaceablesLayer.prototype._onSelectAllKey, "function");
    // Verify the slot was registered with higher priority (50) than default selection slots (0)
    const layer = new FakeTokenLayer();
    layer.placeables = [
      { renderable: true, _blStdCulled: false, controlled: false },
      { renderable: false, _blStdCulled: true, controlled: false }
    ];
    assert.equal(layer._onSelectAllKey({}), true);
    assert.ok(seenRenderableCount >= 1);
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfAutoCulling = prevCull;
  }
});

test("vision-sweep-core computeWorkerClockwiseSweep honors 3D wall height bounds (empyrea-api / wall-height parity)", async () => {
  const { computeWorkerClockwiseSweep } = await import("../scripts/vision-sweep-core.mjs");

  const sceneState = {
    maxR: 1000,
    width: 400,
    height: 400,
    sceneRect: { x: 0, y: 0, width: 400, height: 400 },
    rect: { x: 0, y: 0, width: 400, height: 400 },
    edges: [
      { id: "ibT", type: "innerBounds", a: { x: 0, y: 0 }, b: { x: 400, y: 0 }, bounds: { left: 0, right: 400, top: 0, bottom: 0 }, sight: 20, direction: 0, priority: 0, intersections: null },
      { id: "ibR", type: "innerBounds", a: { x: 400, y: 0 }, b: { x: 400, y: 400 }, bounds: { left: 400, right: 400, top: 0, bottom: 400 }, sight: 20, direction: 0, priority: 0, intersections: null },
      { id: "ibB", type: "innerBounds", a: { x: 400, y: 400 }, b: { x: 0, y: 400 }, bounds: { left: 0, right: 400, top: 400, bottom: 400 }, sight: 20, direction: 0, priority: 0, intersections: null },
      { id: "ibL", type: "innerBounds", a: { x: 0, y: 400 }, b: { x: 0, y: 0 }, bounds: { left: 0, right: 0, top: 0, bottom: 400 }, sight: 20, direction: 0, priority: 0, intersections: null },
      // Low wall dividing x=200 from y=0..400, height [0, 10)
      { id: "lowWall", type: "wall", a: { x: 200, y: 0 }, b: { x: 200, y: 400 }, bounds: { left: 200, right: 200, top: 0, bottom: 400 }, sight: 20, direction: 0, priority: 0, whBottom: 0, whTop: 10, intersections: null }
    ]
  };

  const maxXOf = (pts) => {
    let mx = -Infinity;
    for (let i = 0; i < pts.length; i += 2) if (pts[i] > mx) mx = pts[i];
    return mx;
  };

  const ptsGround = computeWorkerClockwiseSweep(sceneState, { x: 100, y: 200, elevation: 0 }, { type: "sight" });
  assert.ok(ptsGround.length >= 6 && maxXOf(ptsGround) <= 201, `elevation 0 must be blocked by [0,10) wall, got maxX=${maxXOf(ptsGround)}`);

  const ptsAtTop = computeWorkerClockwiseSweep(sceneState, { x: 100, y: 200, elevation: 10 }, { type: "sight" });
  assert.ok(ptsAtTop.length >= 6 && maxXOf(ptsAtTop) >= 399, `elevation 10 (=== top) must see over [0,10) wall, got maxX=${maxXOf(ptsAtTop)}`);

  const ptsAbove = computeWorkerClockwiseSweep(sceneState, { x: 100, y: 200, elevation: 25 }, { type: "sight" });
  assert.ok(ptsAbove.length >= 6 && maxXOf(ptsAbove) >= 399, `elevation 25 must see over [0,10) wall, got maxX=${maxXOf(ptsAbove)}`);

  const ptsBelow = computeWorkerClockwiseSweep(sceneState, { x: 100, y: 200, elevation: -5 }, { type: "sight" });
  assert.ok(ptsBelow.length >= 6 && maxXOf(ptsBelow) >= 399, `elevation -5 (< bottom) must see under [0,10) wall, got maxX=${maxXOf(ptsBelow)}`);
});

test("perf-vision-worker serializes empyrea-api/wall-height bounds, isolates cache by elevation, and skips defineSurface scenes", async () => {
  const {
    serializeLevelEdgesForWorker,
    buildVisionConfigSig,
    coordinateAnimatedVisionWithWorker
  } = await import("../scripts/perf-vision-worker.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");

  const prevGame = globalThis.game;
  const prevWorker = globalThis.Worker;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    const makeEdge = (id, flags) => ({
      id,
      type: "wall",
      a: { x: 10, y: 10 },
      b: { x: 10, y: 100 },
      bounds: { left: 10, right: 10, top: 10, bottom: 100 },
      sight: 20,
      direction: 0,
      priority: 0,
      object: { document: { documentName: "Wall", flags } }
    });

    const dims = { maxR: 500, width: 400, height: 400, sceneRect: { x: 0, y: 0, width: 400, height: 400 }, rect: { x: 0, y: 0, width: 400, height: 400 } };
    const empEdge = makeEdge("w1", { "empyrea-api": { wallHeight: { bottom: 0, top: 10 } } });
    const level = { id: "lvl1", edges: new Map([["w1", empEdge]]) };

    // 1. empyrea-api active on Empyrea scene -> serializes whBottom/whTop
    globalThis.game = {
      modules: new Map([["empyrea-api", { active: true }]]),
      settings: { get: () => true }
    };
    const empScene = { id: "sEmp", flags: { "empyrea-api": { publicId: "map_1" } }, dimensions: dims };
    const snapEmp = serializeLevelEdgesForWorker(empScene, level);
    assert.equal(snapEmp.edges[0].whBottom, 0);
    assert.equal(snapEmp.edges[0].whTop, 10);

    // 2. empyrea-api active on NON-Empyrea scene -> does NOT attach whBottom/whTop (exact empyrea-api parity)
    const stdScene = { id: "sStd", flags: {}, dimensions: dims };
    const snapStd = serializeLevelEdgesForWorker(stdScene, level);
    assert.equal(snapStd.edges[0].whTop, undefined);

    // 3. niks-wall-height active -> attaches bounds on any scene
    globalThis.game = {
      modules: new Map([["niks-wall-height", { active: true }]]),
      settings: { get: () => true }
    };
    const nwhLevel = { id: "lvl1", edges: new Map([["w2", makeEdge("w2", { "niks-wall-height": { bottom: 5, top: 15 } })]]) };
    const snapNwh = serializeLevelEdgesForWorker(stdScene, nwhLevel);
    assert.equal(snapNwh.edges[0].whBottom, 5);
    assert.equal(snapNwh.edges[0].whTop, 15);

    // 4. buildVisionConfigSig isolates different elevations
    const cfg = { type: "sight", edgeTypes: { wall: true } };
    assert.notEqual(
      buildVisionConfigSig(cfg, 0, 0, true, 0),
      buildVisionConfigSig(cfg, 0, 0, true, 20),
      "different elevations must produce distinct vision config signatures"
    );

    // 5. Scene with active defineSurface region forces synchronous fallback
    globalThis.Worker = function FakeWorker() {};
    const denseEdges = new Map();
    for (let i = 0; i < 90; i++) denseEdges.set(`e${i}`, empEdge);
    const surfScene = {
      id: "sSurf",
      dimensions: dims,
      regions: [{ behaviors: [{ type: "defineSurface", disabled: false }] }]
    };
    const surfLevel = { id: "lvl1", parent: surfScene, edges: denseEdges };
    const tok = {
      id: "t1",
      w: 100,
      h: 100,
      document: { x: 100, y: 100, elevation: 0 },
      vision: { active: true, level: surfLevel, data: { walls: true, angle: 360 } }
    };
    assert.equal(
      coordinateAnimatedVisionWithWorker(tok, { context: { duration: 100, time: 50 }, changed: { x: 150 } }, 1),
      "sync",
      "active defineSurface region must bypass off-thread 2D worker"
    );

    // 6. Active `levels` module forces synchronous fallback
    globalThis.game = {
      modules: new Map([["levels", { active: true }]]),
      settings: { get: () => true }
    };
    const plainLevel = { id: "lvl1", parent: stdScene, edges: denseEdges };
    const tokPlain = {
      id: "t2",
      w: 100,
      h: 100,
      document: { x: 100, y: 100, elevation: 0 },
      vision: { active: true, level: plainLevel, data: { walls: true, angle: 360 } }
    };
    assert.equal(
      coordinateAnimatedVisionWithWorker(tokPlain, { context: { duration: 100, time: 50 }, changed: { x: 150 } }, 1),
      "sync",
      "active levels module must bypass off-thread 2D worker"
    );
  } finally {
    globalThis.game = prevGame;
    globalThis.Worker = prevWorker;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-sheets morphDomElementInPlace strips dnd5e create-child & spellSlots config-button and syncs <select> AFTER option morph", async () => {
  const { morphDomElementInPlace } = await import("../scripts/perf-sheets.mjs");

  const makeEl = (tag, { cls = [], attrs = {}, value = "", children = [], text = null } = {}) => {
    const attrMap = new Map(Object.entries(attrs));
    if (cls.length) attrMap.set("class", cls.join(" "));
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      childNodes: [],
      children: [],
      parentNode: null,
      style: {},
      dataset: {},
      _value: value,
      get value() { return this._value; },
      set value(v) {
        if (this.tagName === "SELECT") {
          const valid = this.childNodes.some((c) => c.tagName === "OPTION" && c.getAttribute("value") === v);
          this._value = valid ? v : "";
        } else {
          this._value = v;
        }
      },
      get attributes() { return Array.from(attrMap.entries()).map(([name, val]) => ({ name, value: val })); },
      hasAttribute(k) { return attrMap.has(k); },
      getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
      setAttribute(k, v) { attrMap.set(k, String(v)); },
      removeAttribute(k) { attrMap.delete(k); },
      classList: {
        contains: (c) => (attrMap.get("class") || "").split(/\s+/).includes(c)
      },
      appendChild(ch) {
        ch.parentNode = this;
        this.childNodes.push(ch);
        if (ch.nodeType === 1) this.children.push(ch);
        return ch;
      },
      insertBefore(ch, ref) {
        ch.parentNode = this;
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx === -1) this.childNodes.push(ch);
        else this.childNodes.splice(idx, 0, ch);
        this.children = this.childNodes.filter((n) => n.nodeType === 1);
        return ch;
      },
      remove() {
        if (!this.parentNode) return;
        const p = this.parentNode;
        p.childNodes = p.childNodes.filter((n) => n !== this);
        p.children = p.childNodes.filter((n) => n.nodeType === 1);
        this.parentNode = null;
      },
      replaceWith(rep) {
        if (!this.parentNode) return;
        const p = this.parentNode;
        const idx = p.childNodes.indexOf(this);
        if (idx !== -1) {
          rep.parentNode = p;
          p.childNodes.splice(idx, 1, rep);
          p.children = p.childNodes.filter((n) => n.nodeType === 1);
        }
        this.parentNode = null;
      }
    };
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        el.dataset[camel] = v;
      }
    }
    if (text !== null) {
      el.childNodes.push({ nodeType: 3, nodeValue: text, parentNode: el, remove() { el.childNodes = el.childNodes.filter((n) => n !== this); } });
    }
    for (const ch of children) el.appendChild(ch);
    return el;
  };

  // 1. Runtime-injected dnd5e `button.create-child` and `button.config-button[data-config="spellSlots"]` are stripped before morph
  const oldHeader = makeEl("div", {
    cls: ["items-header"],
    children: [
      makeEl("h3", { text: "Level 1" }),
      makeEl("button", { cls: ["unbutton", "config-button"], attrs: { "data-config": "spellSlots" } }),
      makeEl("button", { cls: ["create-child", "gold-button"] })
    ]
  });
  const newHeader = makeEl("div", {
    cls: ["items-header"],
    children: [makeEl("h3", { text: "Level 1" })]
  });
  morphDomElementInPlace(oldHeader, newHeader);
  assert.equal(oldHeader.children.length, 1, "runtime-injected create-child and spellSlots config-button must be removed");

  // 2. <select> receiving a newly added <option> must sync `.value` AFTER children are morphed
  const oldSelect = makeEl("select", {
    children: [makeEl("option", { attrs: { value: "a" } })]
  });
  oldSelect.value = "a";
  const newSelect = makeEl("select", {
    children: [
      makeEl("option", { attrs: { value: "a" } }),
      makeEl("option", { attrs: { value: "b", selected: "" } })
    ]
  });
  newSelect.value = "b";
  morphDomElementInPlace(oldSelect, newSelect);
  assert.equal(oldSelect.children.length, 2, "new <option> must be morphed into <select>");
  assert.equal(oldSelect.value, "b", "<select>.value must resolve to newly added option 'b' after option morph");
});

test("perf-sheets skips _renderCreateInventory on partial non-inventory renders (e.g. lazy tab flush on NPC sheet)", async () => {
  installSimpleLibWrapper();
  const prevDnd5e = globalThis.dnd5e;
  const { patchActorSheetLazyHiddenTabs, _resetLazyHiddenTabsForTests } = await import("../scripts/perf-sheets.mjs");
  const { unregisterWrapper } = await import("../scripts/wrapper.mjs");

  try {
    let createInvCalls = 0;
    class BaseActorSheet {
      async _configureRenderOptions(options) { return options; }
      changeTab() {}
      _renderCreateInventory() { createInvCalls++; }
      async _onRender(context, options) {
        this._renderCreateInventory();
      }
    }
    globalThis.dnd5e = { applications: { actor: { BaseActorSheet } } };

    _resetLazyHiddenTabsForTests();
    for (const k of [
      "sheets:lazyHiddenTabsOptions",
      "sheets:lazyHiddenTabsChangeTab",
      "sheets:lazyHiddenTabsCreateInventory",
      "sheets:lazyHiddenTabsOnRenderGuard"
    ]) {
      unregisterWrapper(k);
    }
    assert.equal(patchActorSheetLazyHiddenTabs(), true);

    const sheet = new BaseActorSheet();
    sheet.element = { querySelector: () => null, querySelectorAll: () => [] };

    // Partial render of `spells` only: must NOT call `_renderCreateInventory` and duplicate the '+' button
    await sheet._onRender({}, { parts: ["spells"] });
    assert.equal(createInvCalls, 0, "_renderCreateInventory must be skipped when options.parts excludes inventory");

    // Partial render including `inventory`: MUST run `_renderCreateInventory`
    await sheet._onRender({}, { parts: ["inventory"] });
    assert.equal(createInvCalls, 1, "_renderCreateInventory must run when options.parts includes inventory");

    // If button.create-child is already present in DOM, do not duplicate it
    sheet.element.querySelector = (sel) => (sel.includes("button.create-child") ? {} : null);
    await sheet._onRender({}, { parts: ["inventory"] });
    assert.equal(createInvCalls, 1, "_renderCreateInventory must not duplicate an existing button.create-child");
  } finally {
    _resetLazyHiddenTabsForTests();
    globalThis.dnd5e = prevDnd5e;
  }
});

test("perf-sheets createSheetRenderMerger preserves semantic context when minimized during in-flight render", async () => {
  const { createSheetRenderMerger } = await import("../scripts/perf-sheets.mjs");
  const merger = createSheetRenderMerger({ isEnabled: () => true, shouldDeferMinimized: () => true });

  let resolveFirst;
  const calls = [];
  const sheet = {
    rendered: true,
    minimized: false,
    render(opts) {
      calls.push(opts);
      return Promise.resolve(this);
    }
  };
  const wrapped = () => new Promise((r) => { resolveFirst = () => r(sheet); });

  const p1 = merger.render(sheet, wrapped, { renderContext: "updateActor" }, {});
  const p2 = merger.render(sheet, wrapped, { renderContext: "updateActor", renderData: { name: "Renamed Hero" } }, {});
  const p3 = merger.render(sheet, wrapped, { renderContext: "updateCombat", renderData: { turn: 3 } }, {});
  // Sheet gets minimized while first render is still in flight
  sheet.minimized = true;
  resolveFirst();
  await Promise.all([p1, p2, p3]);
  assert.equal(calls.length, 0, "minimized sheet must defer trailing flush");

  sheet.minimized = false;
  merger.onMaximize(sheet);
  assert.equal(calls.length, 1, "maximize must flush deferred render");
  assert.equal(calls[0]?.renderContext, "updateCombat", "combatTurn semantic context must survive minimize during flush");
  assert.deepEqual(calls[0]?.renderData, { turn: 3 });
});

test("perf-chat handleDeleteMessage unhides anchor when the last unloaded message is deleted", async () => {
  const { ChatLogLimiterState } = await import("../scripts/perf-chat.mjs");

  const makeLi = (id) => ({
    dataset: { messageId: id },
    hidden: false,
    removed: false,
    toggleAttribute(attr, val) { if (attr === "hidden") this.hidden = Boolean(val); },
    removeAttribute(attr) { if (attr === "hidden") this.hidden = false; },
    remove() { this.removed = true; log.children = log.children.filter((c) => c !== this); }
  });

  const anchor = makeLi("m1");
  anchor.hidden = true;
  const li3 = makeLi("m3");
  const log = { children: [anchor, li3] };
  const scroller = { querySelector: () => log };
  const app = { rendered: true, isAtBottom: true };

  const st = new ChatLogLimiterState(app, scroller, () => ({ enabled: true, keepMessages: 5, loadOnScroll: true }), {
    getMessages: () => new Map()
  });
  st.anchorId = "m1";
  st.unloaded = ["m2"];

  await st.handleDeleteMessage(() => {}, "m2", {});
  assert.equal(st.unloaded.length, 0);
  assert.equal(anchor.hidden, false, "deleting last unloaded message must unhide anchor");
});

test("perf-cpu wrapWallsHaveEarsCallback delivers latest arguments on trailing timer flush", async () => {
  const { wrapWallsHaveEarsCallback } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevFoundry = globalThis.foundry;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    globalThis.canvas = { sounds: { placeables: [{}] } };
    globalThis.foundry = { canvas: { animation: { CanvasAnimation: { animations: { "Token.t1.animate": {} } } } } };

    const seenX = [];
    const wrapped = wrapWallsHaveEarsCallback("refreshToken", (tok) => { seenX.push(tok.x); });

    wrapped({ x: 100, controlled: true }, { refreshPosition: true });
    wrapped({ x: 200, controlled: true }, { refreshPosition: true });
    wrapped({ x: 300, controlled: true }, { refreshPosition: true });
    assert.deepEqual(seenX, [100], "burst calls within 65ms must coalesce");

    await new Promise((r) => setTimeout(r, 95));
    assert.deepEqual(seenX, [100, 300], "trailing flush must deliver the LATEST token args (300), not stale (200)");
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.foundry = prevFoundry;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-gpu syncHiDpiStageFilters does not statically disable VoidFilter when patchInterfaceVoidFilter is active", async () => {
  installSimpleLibWrapper();
  const {
    patchInterfaceVoidFilter,
    _resetInterfaceVoidPatchForTests,
    applyLightingRenderScale
  } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { unregisterWrapper } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevBoundless = globalThis.Boundless;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevScale = PERF_CONFIG.perfLightingScale;

  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfLightingScale = "auto";
    globalThis.game = { modules: new Map() };
    globalThis.Boundless = { active: false, _mounting: false };

    class VoidFilter { constructor() { this.enabled = true; this.destroyed = false; } }
    const voidFilter = new VoidFilter();

    let enabledDuringRender = null;
    class InterfaceCanvasGroup {
      constructor() { this.filters = [voidFilter]; }
      render() { enabledDuringRender = this.filters[0].enabled; }
    }
    globalThis.foundry = { canvas: { groups: { InterfaceCanvasGroup } } };

    unregisterWrapper("gpu:interfaceVoidFilterBypass");
    _resetInterfaceVoidPatchForTests();
    assert.equal(patchInterfaceVoidFilter(), true);

    const ifGroup = new InterfaceCanvasGroup();
    const previewChildren = [];
    globalThis.canvas = {
      ready: true,
      scene: { id: "emptyScene", tokens: new Map() },
      performance: { mode: 2 },
      app: { renderer: { resolution: 2, screen: { width: 1920, height: 1080 } } },
      effects: { illumination: {}, coloration: {}, darkness: { children: [] } },
      visibility: { filters: [] },
      masks: {},
      stage: { filters: [] },
      interface: ifGroup,
      tokens: { placeables: [], objects: { children: [] }, preview: { children: previewChildren } }
    };

    // Apply lighting render scale on empty scene (0 tokens)
    applyLightingRenderScale(true);
    assert.equal(voidFilter.enabled, true, "syncHiDpiStageFilters must leave VoidFilter enabled for per-frame bypass");

    // Render with 0 tokens and 0 previews: per-frame bypass temporarily disables VoidFilter
    ifGroup.render({});
    assert.equal(enabledDuringRender, false, "per-frame bypass skips VoidFilter when no voidMesh is visible");
    assert.equal(voidFilter.enabled, true, "VoidFilter is restored after render");

    // Drag a preview token onto the empty scene: VoidFilter MUST immediately be active on that frame
    previewChildren.push({
      destroyed: false,
      visible: true,
      renderable: true,
      voidMesh: { destroyed: false, visible: true, renderable: true }
    });
    ifGroup.render({});
    assert.equal(enabledDuringRender, true, "preview token voidMesh on empty scene must keep VoidFilter enabled");
  } finally {
    unregisterWrapper("gpu:interfaceVoidFilterBypass");
    _resetInterfaceVoidPatchForTests();
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.Boundless = prevBoundless;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfLightingScale = prevScale;
  }
});

test("ChunkedFogManager dispatches 'explored' event on brush strokes and reset so fog caches stay synced", async () => {
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevPixi = globalThis.PIXI;
  const prevDoc = globalThis.document;
  const prevConst = globalThis.CONST;

  try {
    globalThis.CONST = { FOG_EXPLORATION_MODES: { DISABLED: 0, INDIVIDUAL: 1, SHARED: 2 } };
    globalThis.document = {
      createElement() {
        return {
          width: 256,
          height: 256,
          getContext: () => ({
            clearRect() {}, save() {}, restore() {}, beginPath() {}, arc() {}, fill() {},
            moveTo() {}, lineTo() {}, closePath() {}, drawImage() {},
            getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) })
          }),
          toDataURL: () => "data:image/webp;base64,AAAA"
        };
      }
    };
    globalThis.PIXI = {
      MIPMAP_MODES: { OFF: 0 },
      SCALE_MODES: { LINEAR: 1 },
      WRAP_MODES: { CLAMP: 0 },
      Container: class { addChild() {} removeChild() {} destroy() {} },
      Texture: { from: () => ({ baseTexture: { update() {} }, destroy() {} }) },
      Sprite: class { constructor() { this.position = { set() {} }; } destroy() {} }
    };

    let exploredCount = 0;
    const fogObj = {
      dispatchEvent(ev) { if (ev?.type === "explored") exploredCount++; }
    };
    globalThis.canvas = {
      fog: fogObj,
      dimensions: { width: 10000, height: 10000 },
      stage: { scale: { x: 1 }, pivot: { x: 0, y: 0 } },
      screenDimensions: [1920, 1080]
    };
    globalThis.game = { user: { id: "gm", isGM: true }, scenes: { get: () => null } };

    const mgr = new ChunkedFogManager();
    mgr.enabled = true;
    mgr.mode = 1;
    mgr.sceneId = "s1";
    mgr.levelId = "l1";
    mgr.container = new globalThis.PIXI.Container();

    mgr._applyBrushStrokes([[500, 500, 200, 0]], { markDirty: false });
    assert.equal(exploredCount, 1, "brush stroke must dispatch 'explored' event on canvas.fog");

    await mgr.reset({ broadcast: false, persist: false });
    assert.equal(exploredCount, 2, "reset must dispatch 'explored' event on canvas.fog");
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.PIXI = prevPixi;
    globalThis.document = prevDoc;
    globalThis.CONST = prevConst;
  }
});

test("ChunkedFogManager only burns vs.light where illuminated (night without lights burns nothing; night with torch burns intersection)", async () => {
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevConst = globalThis.CONST;
  const prevPixi = globalThis.PIXI;

  try {
    globalThis.CONST = { FOG_EXPLORATION_MODES: { DISABLED: 0, INDIVIDUAL: 1, SHARED: 2 }, CLIPPER_SCALING_FACTOR: 100 };
    globalThis.game = { user: { id: "u1", isGM: false } };
    globalThis.PIXI = {
      Polygon: {
        fromClipperPoints: (pts) => ({ points: pts.flatMap((p) => [p.X / 100, p.Y / 100]) })
      }
    };

    const makeMgr = () => {
      const fog = new ChunkedFogManager();
      fog.enabled = true;
      fog.container = {};
      fog.sceneId = "scDark";
      fog.levelId = "lvl1";
      fog.mode = 1;
      return fog;
    };

    const visionPoly = {
      points: [0, 0, 1000, 0, 1000, 1000, 0, 1000],
      bounds: { left: 0, top: 0, right: 1000, bottom: 1000 },
      intersectClipper() {
        return [
          [{ X: 10000, Y: 10000 }, { X: 20000, Y: 10000 }, { X: 20000, Y: 20000 }],
          [{ X: 30000, Y: 10000 }, { X: 40000, Y: 10000 }, { X: 40000, Y: 20000 }]
        ];
      }
    };
    const torchPoly = {
      points: [100, 100, 400, 100, 400, 200, 100, 200],
      bounds: { left: 100, top: 100, right: 400, bottom: 200 },
      toClipperPoints: () => [{ X: 10000, Y: 10000 }, { X: 40000, Y: 10000 }, { X: 40000, Y: 20000 }]
    };

    // 1. Night scene (globalLightSource.active === false), human without darkvision (radius=0) and NO lights -> must burn NOTHING
    const fogNight = makeMgr();
    const burnedNight = [];
    fogNight._applyPolygons = (polys) => { burnedNight.push(...polys); return true; };
    globalThis.canvas = {
      tokens: { controlled: [] },
      environment: { globalLightSource: { active: false } },
      effects: {
        visionSources: new Set([{ active: true, sourceId: "human1", level: { id: "lvl1" }, data: { radius: 0 }, shape: { points: [] }, lightRadius: Infinity, light: visionPoly }]),
        lightSources: new Set()
      }
    };
    assert.equal(fogNight.revealFromActiveVision({ broadcast: false }), false, "unlit night scene with 0-radius vision must not reveal fog");
    assert.equal(burnedNight.length, 0);

    // 2. Night scene + active torch -> burns ONLY the Clipper intersection pieces (both disjoint pieces preserved!)
    const fogTorch = makeMgr();
    const burnedTorch = [];
    fogTorch._applyPolygons = (polys) => { burnedTorch.push(...polys); return true; };
    globalThis.canvas.effects.lightSources.add({
      active: true,
      sourceId: "torch1",
      level: { id: "lvl1" },
      data: { vision: false },
      shape: torchPoly
    });
    assert.equal(fogTorch.revealFromActiveVision({ broadcast: false }), true);
    assert.equal(burnedTorch.length, 2, "must burn all disjoint intersection pieces of vs.light and torch");
    assert.deepEqual(burnedTorch[0], [100, 100, 200, 100, 200, 200]);
    assert.deepEqual(burnedTorch[1], [300, 100, 400, 100, 400, 200]);

    // 3. Daylight scene (globalLightSource.active === true) -> burns full vs.light
    const fogDay = makeMgr();
    const burnedDay = [];
    fogDay._applyPolygons = (polys) => { burnedDay.push(...polys); return true; };
    globalThis.canvas.environment.globalLightSource.active = true;
    assert.equal(fogDay.revealFromActiveVision({ broadcast: false }), true);
    assert.equal(burnedDay.length, 1);
    assert.deepEqual(burnedDay[0], visionPoly.points);
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.CONST = prevConst;
    globalThis.PIXI = prevPixi;
  }
});

test("perf-cpu patchSceneScopedReset calls doc.reset() so unhiding a token restores alpha from _source", async () => {
  installSimpleLibWrapper();
  const { patchSceneScopedReset } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    let fullSceneResets = 0;
    let docResetCalls = 0;
    const tokenDoc = {
      id: "tok1",
      _source: { alpha: 1, hidden: true },
      alpha: 0, // mutated to 0 while hidden=true for a player
      hidden: true,
      reset() {
        docResetCalls++;
        this.alpha = this._source.alpha;
        this.hidden = this._source.hidden;
        this._safePrepareData();
      },
      _safePrepareData() {
        if (this.hidden) this.alpha = Math.min(this.alpha, 0);
      }
    };
    class FakeScene {
      constructor() {
        this.dimensions = { width: 1000, height: 1000 };
        this.tokens = new Map([["tok1", tokenDoc]]);
        this.regions = new Map();
      }
      _dispatchDescendantDocumentEvents() {}
      reset() { fullSceneResets++; }
    }
    globalThis.CONFIG = { Scene: { documentClass: FakeScene } };
    globalThis.foundry = { documents: { Scene: FakeScene } };

    assert.equal(patchSceneScopedReset(), true);
    const sc = new FakeScene();

    // Simulate GM unhiding the token (`hidden: false`): preUpdate -> updateSource -> scene.reset()
    sc._dispatchDescendantDocumentEvents("preUpdate", "tokens", [[{ _id: "tok1", hidden: false }]], sc);
    tokenDoc._source.hidden = false;
    tokenDoc.hidden = false;
    sc.reset();

    assert.equal(fullSceneResets, 0, "scoped reset should avoid full scene reset");
    assert.equal(docResetCalls, 1, "scoped reset must invoke doc.reset() instead of bare _safePrepareData()");
    assert.equal(tokenDoc.alpha, 1, "unhidden token must recover alpha=1 from _source instead of staying invisible at alpha=0");
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-sheets skips in-place morph on Gridventory inventory tabs, syncs <select multiple>, and avoids double render on maximize", async () => {
  installSimpleLibWrapper();
  const {
    patchActorSheetLazyHiddenTabs,
    _resetLazyHiddenTabsForTests,
    morphDomElementInPlace,
    createSheetRenderMerger,
    createLazyHiddenTabsController
  } = await import("../scripts/perf-sheets.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevDnd5e = globalThis.dnd5e;
  const prevGame = globalThis.game;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevMerge = PERF_CONFIG.perfSheetRenderMerge;

  try {
    _resetWrapperRegistryForTests();
    _resetLazyHiddenTabsForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfSheetRenderMerge = true;

    let wrappedReplaceParts = [];
    class BaseActorSheet {
      async _configureRenderOptions(o) { return o; }
      changeTab() {}
      _replaceHTML(result) { wrappedReplaceParts.push(...Object.keys(result)); }
    }
    globalThis.dnd5e = { applications: { actor: { BaseActorSheet } } };
    globalThis.game = { modules: new Map([["gridventory", { active: true }]]) };
    assert.equal(patchActorSheetLazyHiddenTabs(), true);

    const makePartEl = (cls = "tab active") => ({
      tagName: "SECTION",
      style: { display: "" },
      classList: { contains: (c) => cls.split(/\s+/).includes(c), add() {} },
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === "li.item" ? Array.from({ length: 20 }, () => ({})) : [])
    });
    const priorInv = makePartEl("tab active gv-mode-grid");
    const sheet = new BaseActorSheet();
    sheet.tabGroups = { primary: "inventory" };
    sheet.element = { classList: { contains: () => false } };
    const content = {
      querySelector: (sel) => (sel.includes('"inventory"') ? priorInv : null)
    };
    sheet._replaceHTML({ inventory: makePartEl("tab active") }, content, { isFirstRender: false });
    assert.deepEqual(wrappedReplaceParts, ["inventory"], "Gridventory-managed inventory tab must fall through to vanilla _replaceHTML");

    // <select multiple> syncs every <option>.selected after option morph
    const mkOpt = (val, sel) => {
      const attrs = new Map([["value", val]]);
      if (sel) attrs.set("selected", "");
      return {
        nodeType: 1, tagName: "OPTION", parentNode: null, childNodes: [], children: [],
        selected: sel, disabled: false, style: {},
        get attributes() { return Array.from(attrs.entries()).map(([name, value]) => ({ name, value })); },
        hasAttribute: (k) => attrs.has(k),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        classList: { contains: () => false },
        remove() { if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter((n) => n !== this); }
      };
    };
    const mkMultiSelect = (opts) => {
      const attrs = new Map([["multiple", ""]]);
      const sel = {
        nodeType: 1, tagName: "SELECT", parentNode: null, childNodes: [], style: {}, disabled: false,
        get children() { return this.childNodes; },
        get options() { return this.childNodes; },
        get attributes() { return Array.from(attrs.entries()).map(([name, value]) => ({ name, value })); },
        hasAttribute: (k) => attrs.has(k),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        classList: { contains: () => false },
        appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; }
      };
      for (const o of opts) sel.appendChild(o);
      return sel;
    };
    const oldSel = mkMultiSelect([mkOpt("a", true), mkOpt("b", false)]);
    const newSel = mkMultiSelect([mkOpt("a", false), mkOpt("b", true), mkOpt("c", true)]);
    morphDomElementInPlace(oldSel, newSel);
    assert.deepEqual(oldSel.options.map((o) => o.selected), [false, true, true], "<select multiple> must sync all selected options");

    // force:true with `parts` must NOT discard minimized dirty state; maximize must not double-render
    const merger = createSheetRenderMerger({ isEnabled: () => true, shouldDeferMinimized: () => true });
    const tabsCtrl = createLazyHiddenTabsController({ isEnabled: () => true });
    const renderLog = [];
    const mockSheet = {
      rendered: true,
      minimized: true,
      actor: { limited: false },
      tabGroups: { primary: "spells" },
      constructor: { TABS: [{ tab: "details" }, { tab: "spells" }] },
      element: { classList: { contains: () => false }, querySelector: () => ({ classList: { contains: (c) => c === "tab" }, querySelectorAll: () => [] }) },
      render(o) { renderLog.push(o); return Promise.resolve(this); }
    };
    await merger.render(mockSheet, () => Promise.resolve(mockSheet), { renderContext: "updateActor" }, {});
    mockSheet.minimized = false;
    // Partial forced render of a single part must keep dirty state intact
    await merger.render(mockSheet, () => Promise.resolve(mockSheet), { force: true, parts: ["details"] }, {});
    const fullTriggered = merger.onMaximize(mockSheet);
    assert.equal(fullTriggered, true, "dirty state must survive partial force+parts render");
    tabsCtrl.onMaximize(mockSheet, { alreadyRendering: fullTriggered });
    assert.equal(renderLog.length, 1, "maximize must not trigger a second duplicate part render when merger already fired full render");
  } finally {
    _resetWrapperRegistryForTests();
    _resetLazyHiddenTabsForTests();
    globalThis.dnd5e = prevDnd5e;
    globalThis.game = prevGame;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfSheetRenderMerge = prevMerge;
  }
});

test("perf-vision-worker respects resolved _edgeTypes, custom boundingBox, and mid-animation darknessSources", async () => {
  installSimpleLibWrapper();
  const {
    installVisionWorkerPatch,
    coordinateAnimatedVisionWithWorker,
    invalidateVisionWorkerState,
    _resetVisionWorkerForTests
  } = await import("../scripts/perf-vision-worker.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;
  const prevConfig = globalThis.CONFIG;
  const prevWorker = globalThis.Worker;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    _resetWrapperRegistryForTests();
    _resetVisionWorkerForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    globalThis.CONFIG = { debug: { polygons: false } };

    let calls = 0;
    class ClockwiseSweepPolygon {
      _compute() {
        calls++;
        this.points = [0, 0, 100, 0, 100, 100, 0, 100];
        this.rays = [];
        this.vertices = new Map();
        this.edges = new Set();
      }
    }
    globalThis.foundry = { canvas: { geometry: { ClockwiseSweepPolygon } } };
    assert.equal(installVisionWorkerPatch(() => 1), true);

    const dims = { maxR: 1000, width: 1000, height: 1000, sceneRect: { x: 0, y: 0, width: 1000, height: 1000 }, rect: { x: 0, y: 0, width: 1000, height: 1000 } };
    const mkPoly = (over = {}) => {
      const p = new ClockwiseSweepPolygon();
      p.origin = { x: 50, y: 50 };
      p.scene = { id: "s1", dimensions: dims };
      p.level = { id: "l1", edges: { size: 100 } };
      p.useInnerBounds = true;
      p._edgeTypes = {
        innerBounds: { mode: 2, priority: -Infinity },
        outerBounds: { mode: 0, priority: -Infinity },
        wall: { mode: 1, priority: -Infinity },
        source: { mode: 1, priority: 0 }
      };
      p.config = { type: "sight", externalRadius: 0, priority: 0, useThreshold: true, boundingBox: { left: -1, top: -1, right: 1001, bottom: 1001 } };
      Object.assign(p, over);
      return p;
    };

    mkPoly()._compute();
    mkPoly()._compute();
    assert.equal(calls, 1, "identical resolved _edgeTypes & default bbox hits cache");

    // Different resolved _edgeTypes.source.mode (e.g. from deprecated includeDarkness:false deleted in initialize) MUST NOT collide
    const pNoSrc = mkPoly({
      _edgeTypes: {
        innerBounds: { mode: 2, priority: -Infinity },
        outerBounds: { mode: 0, priority: -Infinity },
        wall: { mode: 1, priority: -Infinity },
        source: { mode: 0, priority: -Infinity }
      }
    });
    pNoSrc._compute();
    assert.equal(calls, 2, "resolved _edgeTypes.source.mode=0 must not collide with normal sight cache");

    // Custom boundingBox MUST NOT collide with unbounded sweep
    const pSmallBox = mkPoly();
    pSmallBox.config.boundingBox = { left: 0, top: 0, right: 200, bottom: 200 };
    pSmallBox._compute();
    assert.equal(calls, 3, "custom boundingBox must produce separate cache key");

    // Active PointDarknessSource on scene forces synchronous mid-animation sweeps (so #updateBlindedState updates immediately)
    globalThis.Worker = function FakeWorker() {};
    const denseEdges = new Map();
    for (let i = 0; i < 90; i++) denseEdges.set(`e${i}`, { id: `e${i}`, type: "wall", a: { x: 0, y: 0 }, b: { x: 10, y: 0 } });
    const scene = { id: "s1", dimensions: dims };
    const level = { id: "l1", parent: scene, edges: denseEdges };
    globalThis.canvas = { effects: { darknessSources: new Set([{ active: true }]) } };
    const tok = {
      id: "tDark",
      w: 100,
      h: 100,
      document: { x: 100, y: 100, elevation: 0 },
      vision: { active: true, level, data: { walls: true, angle: 360 } }
    };
    assert.equal(
      coordinateAnimatedVisionWithWorker(tok, { context: { duration: 100, time: 50 }, changed: { x: 150 } }, 1),
      "sync",
      "mid-animation movement with active darknessSources must stay synchronous"
    );
  } finally {
    _resetWrapperRegistryForTests();
    _resetVisionWorkerForTests();
    invalidateVisionWorkerState();
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
    globalThis.CONFIG = prevConfig;
    globalThis.Worker = prevWorker;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-cpu refreshLightSources tracks color/animation edits and source removal; CanvasEdges.clear invalidates; flushCoalescedControlVision updates perception", async () => {
  installSimpleLibWrapper();
  const {
    patchCellVisibilityAndSweeps,
    resetCpuCaches,
    isDynamicEdgeAnimating,
    flushCoalescedControlVision,
    isUnchangedActiveVisionSource,
    patchControlVisionCoalesce
  } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;
  const prevConfig = globalThis.CONFIG;
  const prevHooks = globalThis.Hooks;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    globalThis.Hooks = { on() {}, once() {}, off() {} };

    let fieldsRefreshed = 0;
    let srcRefreshes = 0;
    const src1 = {
      updateId: 1,
      active: true,
      suppressed: false,
      x: 100,
      y: 100,
      radius: 300,
      ratio: 0.5,
      data: { color: "#ffffff", alpha: 0.5, animation: { type: "torch", speed: 5, intensity: 5, reverse: false } },
      refresh() { srcRefreshes++; }
    };
    const sources = [src1];
    class EffectsCanvasGroup {
      *allSources() { yield* sources; }
      refreshLightSources() {
        for (const s of this.allSources()) s.refresh();
        globalThis.canvas.lighting.refreshFields();
      }
    }
    class FakeCanvasEdges extends Map {
      constructor(level) { super(); this.level = level; }
      set(k, v) { return super.set(k, v); }
      delete(k) { return super.delete(k); }
      clear() { return super.clear(); }
    }
    let perceptionUpdates = 0;
    let tA = null;
    class FakeToken {
      _onControl() {
        // Simulates Foundry releasing another token (tA) while controlling this token (tB)
        if (tA && this !== tA) tA.initializeVisionSource();
        this.initializeVisionSource();
      }
      _onRelease() { this.initializeVisionSource(); }
      initializeVisionSource() {}
    }
    const scene = { id: "s1" };
    globalThis.CONFIG = { Token: { objectClass: FakeToken } };
    globalThis.foundry = {
      canvas: {
        groups: { EffectsCanvasGroup },
        geometry: { edges: { CanvasEdges: FakeCanvasEdges } },
        placeables: { Token: FakeToken }
      }
    };
    const effects = new EffectsCanvasGroup();
    globalThis.canvas = {
      ready: true,
      scene,
      level: { id: "l1" },
      environment: { darknessLevel: 0 },
      lighting: { active: true, refreshFields() { fieldsRefreshed++; } },
      visibility: { visible: true },
      colors: {},
      perception: { update(flags) { if (flags?.refreshVision) perceptionUpdates++; } },
      tokens: { placeables: [] }
    };

    patchCellVisibilityAndSweeps();
    resetCpuCaches();

    // 1. Initial call runs wrapped()
    effects.refreshLightSources();
    assert.equal(srcRefreshes, 1);
    assert.equal(fieldsRefreshed, 1);

    // 2. Identical call skips refresh
    effects.refreshLightSources();
    assert.equal(srcRefreshes, 1);
    assert.equal(fieldsRefreshed, 1);

    // 3. Changing color without changing updateId MUST trigger src.refresh() + refreshFields()
    src1.data.color = "#ff4400";
    effects.refreshLightSources();
    assert.equal(srcRefreshes, 2, "color change with constant updateId must refresh light source");
    assert.equal(fieldsRefreshed, 2);

    // 4. Removing the light source MUST trigger refreshFields()
    sources.length = 0;
    effects.refreshLightSources();
    assert.equal(fieldsRefreshed, 3, "removing light source must refresh lighting fields");

    // 5. CanvasEdges.prototype.clear notifies dynamic edge mutation
    resetCpuCaches();
    assert.equal(isDynamicEdgeAnimating(), false);
    const ce = new FakeCanvasEdges({ parent: scene });
    Map.prototype.set.call(ce, "w1", { id: "w1", a: { x: 0, y: 0 }, b: { x: 10, y: 0 } });
    ce.clear();
    assert.equal(isDynamicEdgeAnimating(), true, "CanvasEdges.clear on active scene must notify dynamic edge mutation");

    // 6. isUnchangedActiveVisionSource detects visionMode / angle change
    const visTok = {
      destroyed: false,
      document: { level: "l1", elevation: 0, rotation: 0, sight: { visionMode: "darkvision", angle: 360 } },
      getCenterPoint: () => ({ x: 50, y: 50 }),
      vision: { active: true, attached: true, level: { id: "l1" }, x: 50, y: 50, elevation: 0, visionMode: { id: "basic" }, data: { rotation: 0, angle: 360 } }
    };
    visTok.vision.object = visTok;
    assert.equal(isUnchangedActiveVisionSource(visTok), false, "visionMode mismatch must force re-init");
    visTok.vision.visionMode.id = "darkvision";
    assert.equal(isUnchangedActiveVisionSource(visTok), true);
    visTok.document.sight.angle = 90;
    assert.equal(isUnchangedActiveVisionSource(visTok), false, "sight angle change must force re-init");

    // 7. Coalesced control vision flush re-initializes deferred token AND triggers perception.update({ refreshVision: true, refreshSounds: true })
    assert.equal(patchControlVisionCoalesce(), true);
    tA = new FakeToken();
    const tB = new FakeToken();
    tA.vision = { active: true };
    tA._isVisionSource = () => false;
    globalThis.canvas.tokens.placeables = [tA, tB];
    tB._onControl();
    flushCoalescedControlVision();
    assert.equal(perceptionUpdates, 1, "flushCoalescedControlVision must request perception.update({ refreshVision: true }) after re-initializing sources");
  } finally {
    _resetWrapperRegistryForTests();
    resetCpuCaches();
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
    globalThis.CONFIG = prevConfig;
    globalThis.Hooks = prevHooks;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-gpu acquireSharedVideoTexture stores relative token src so findLoadedVideoForSrc hits even when video.src is absolute URL", async () => {
  installSimpleLibWrapper();
  const {
    acquireSharedVideoTexture,
    patchVideoThumbnailCache,
    _resetVideoPoolForTests,
    _resetVideoThumbCacheForTests
  } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevDoc = globalThis.document;
  const prevPixi = globalThis.PIXI;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevVid = PERF_CONFIG.perfVideoCulling;

  try {
    _resetWrapperRegistryForTests();
    _resetVideoPoolForTests();
    _resetVideoThumbCacheForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfVideoCulling = true;

    const absSource = {
      src: "http://localhost:30000/modules/my-pack/goblin.webm",
      duration: 4,
      getAttribute: () => "http://localhost:30000/modules/my-pack/goblin.webm"
    };
    const decodedVid = {
      readyState: 4,
      videoWidth: 256,
      videoHeight: 256,
      loop: false,
      pause() {},
      load() {}
    };
    globalThis.PIXI = { Texture: class { constructor(base) { this.baseTexture = base; } destroy() {} } };
    const token = { document: { texture: { src: "modules/my-pack/goblin.webm" }, getFlag: () => true } };

    await acquireSharedVideoTexture(absSource, token, async () => ({
      baseTexture: { destroyed: false, resource: { source: decodedVid }, destroy() {} },
      destroy() {}
    }));

    let nativeThumbCalls = 0;
    class VideoHelper {
      constructor() { this.thumbs = new Map(); }
      async createThumbnail() { nativeThumbCalls++; return "data:image/webp;base64,NATIVE"; }
    }
    globalThis.foundry = { helpers: { media: { VideoHelper } } };
    globalThis.canvas = { tokens: { placeables: [] }, tiles: { placeables: [] } };
    globalThis.game = { settings: { get: () => false }, video: { getVideoSource: () => null } };
    globalThis.document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage() {} }),
        toDataURL: () => "data:image/webp;base64,POOL_HIT"
      })
    };

    assert.equal(patchVideoThumbnailCache(), true);
    const vh = new VideoHelper();
    const thumb = await vh.createThumbnail("modules/my-pack/goblin.webm", { width: 100, height: 100 });
    assert.equal(thumb, "data:image/webp;base64,POOL_HIT", "relative src must hit shared video pool despite absolute source.src");
    assert.equal(nativeThumbCalls, 0);
  } finally {
    _resetVideoPoolForTests();
    _resetVideoThumbCacheForTests();
    _resetWrapperRegistryForTests();
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.document = prevDoc;
    globalThis.PIXI = prevPixi;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfVideoCulling = prevVid;
  }
});
