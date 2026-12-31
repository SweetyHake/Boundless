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
      const desc = Object.getOwnPropertyDescriptor(owner, prop);
      if (desc && typeof desc.get === "function") {
        const origGet = desc.get;
        const id = nextId++;
        const rec = { owner, prop, desc };
        originals.set(target, rec);
        byId.set(id, rec);
        Object.defineProperty(owner, prop, {
          ...desc,
          get: type === "LISTENER"
            ? function () { fn.call(this); return origGet.call(this); }
            : function () { return fn.call(this, origGet.bind(this)); }
        });
        return id;
      }
      const orig = owner[prop];
      if (typeof orig !== "function") throw new Error(`Target not fn: ${target}`);
      const id = nextId++;
      const rec = { owner, prop, orig };
      originals.set(target, rec);
      byId.set(id, rec);
      owner[prop] = type === "LISTENER"
        ? function (...args) { fn.apply(this, args); return orig.apply(this, args); }
        : function (...args) { return fn.call(this, orig.bind(this), ...args); };
      return id;
    },
    unregister(_mod, idOrTarget) {
      const rec = typeof idOrTarget === "number" ? byId.get(idOrTarget) : originals.get(idOrTarget);
      if (!rec) return;
      if (rec.desc) Object.defineProperty(rec.owner, rec.prop, rec.desc);
      else rec.owner[rec.prop] = rec.orig;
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
    // Deferred activation of a sibling observer token (e.g. non-GM releasing a token so owned sibling regains sight)
    tA.vision = null;
    tA._isVisionSource = () => true;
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

test("perf-cpu patchActorFastResourceReset skips unchanged Item prep on safe HP updates (including _stats metadata) while protecting 0 HP, bloodied, classes, and effects", async () => {
  const { patchActorFastResourceReset, isSafeResourceOnlyActorChanges } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  let itemInitCalls = 0;
  let itemPrepCalls = 0;
  let classInitCalls = 0;
  let classPrepCalls = 0;

  class FakeEmbeddedCollection extends Map {
    constructor(name, model, source) {
      super();
      this.name = name;
      this.model = model;
      this._source = source;
      this._initialized = true;
    }
    initialize() {
      for (const doc of this.values()) doc._initialize();
    }
  }
  class FakeItem {
    constructor(id, type, parent) {
      this.id = id;
      this.type = type;
      this.parent = parent;
      this.effects = new Set();
    }
    _initialize() {
      if (this.type === "class") classInitCalls++;
      else itemInitCalls++;
    }
    _safePrepareData() {
      if (this.type === "class") classPrepCalls++;
      else itemPrepCalls++;
    }
    prepareFinalAttributes() {}
  }
  class FakeActor {
    constructor() {
      this.system = { attributes: { hp: { value: 80, max: 100, effectiveMax: 100 } } };
      this.effects = [];
      this.identifiedItems = new Map([["longsword", new Set(["i1"])]]);
      this.sourcedItems = new Map([["Compendium.dnd5e.items.1", new Set(["i1"])]]);
      const src = [];
      this.items = new FakeEmbeddedCollection("items", this, src);
      const cls = new FakeItem("c1", "class", this);
      this.items.set("c1", cls);
      src.push({ _id: "c1" });
      for (let i = 0; i < 12; i++) {
        const it = new FakeItem(`i${i}`, "spell", this);
        // Non-transfer spell effect (like Fireball/Bless) must STILL be skippable
        if (i < 6) it.effects.add({ transfer: false, disabled: false });
        this.items.set(it.id, it);
        src.push({ _id: it.id });
      }
    }
    updateSource(changes) {
      if (changes?.system?.attributes?.hp?.value !== undefined) {
        this.system.attributes.hp.value = changes.system.attributes.hp.value;
      }
    }
    reset() {
      this.items.initialize();
      this.prepareData();
    }
    prepareData() {
      this.identifiedItems = new Map();
      this.sourcedItems = new Map();
      this.prepareEmbeddedDocuments();
    }
    prepareEmbeddedDocuments() {
      for (const it of this.items.values()) it._safePrepareData();
    }
  }

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = { Actor: { documentClass: FakeActor }, Item: { documentClass: FakeItem } };
    globalThis.foundry = { abstract: { EmbeddedCollection: FakeEmbeddedCollection } };
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    assert.equal(patchActorFastResourceReset(), true);
    const actor = new FakeActor();

    const serverDiff = {
      _id: "actor1",
      _stats: { modifiedTime: 1700000000000, lastModifiedBy: "u1" },
      system: { attributes: { hp: { value: 79 } } }
    };
    assert.equal(isSafeResourceOnlyActorChanges(actor, serverDiff), true);
    actor.updateSource(serverDiff);
    actor.reset();
    assert.equal(itemInitCalls, 0, "unchanged spell items must skip _initialize");
    assert.equal(itemPrepCalls, 0, "unchanged spell items must skip _safePrepareData");
    assert.equal(classInitCalls, 1, "class items must still re-initialize");
    assert.equal(classPrepCalls, 1, "class items must still prepareData");
    assert.equal(actor.identifiedItems.has("longsword"), true, "identifiedItems index must be preserved");
    assert.equal(actor.sourcedItems.has("Compendium.dnd5e.items.1"), true, "sourcedItems index must be preserved");

    // 50% HP crossing still skips unchanged items (bloodied-formula items/effects are guarded individually)
    assert.equal(isSafeResourceOnlyActorChanges(actor, { system: { attributes: { hp: { value: 40 } } } }), true);
    assert.equal(isSafeResourceOnlyActorChanges(actor, { system: { favorites: [] } }), true);
    assert.equal(isSafeResourceOnlyActorChanges(actor, { system: { favorites: null } }), false);

    // 0 HP crossing must still run full item _initialize and _safePrepareData
    assert.equal(isSafeResourceOnlyActorChanges(actor, { system: { attributes: { hp: { value: 0 } } } }), false);
    actor.updateSource({ system: { attributes: { hp: { value: 0 } } } });
    actor.reset();
    assert.equal(itemInitCalls, 12, "crossing 0 HP threshold must run full item _initialize");
    assert.equal(itemPrepCalls, 12, "crossing 0 HP threshold must run full item _safePrepareData");
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-cpu ActorDelta safe resource update skips redundant updateSyntheticActor while guarding unsafe changes and Tough feat", async () => {
  const { patchActorDeltaSinglePrepare, isSafeResourceOnlyActorChanges } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevConfig = globalThis.CONFIG;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    let applyCalls = 0;
    let synPrepCalls = 0;

    class FakeActor {
      constructor(data) {
        this.name = data.name ?? "Goblin";
        this.type = data.type ?? "npc";
        this.destroyed = false;
        this.system = structuredClone(data.system ?? { attributes: { hp: { value: 100, max: 100, effectiveMax: 100 } } });
        // Tough feat passive max-HP bonus must NOT block fast resource path
        this.effects = [{ disabled: false, changes: [{ key: "system.attributes.hp.bonuses.level", value: "+2" }] }];
      }
      allApplicableEffects() { return this.effects; }
      _safePrepareData() { this.prepareData(); }
      prepareData() { synPrepCalls++; }
      toObject() { return { name: this.name, type: this.type, system: structuredClone(this.system) }; }
      updateSource(changes) {
        if (changes?.system?.attributes?.hp?.value !== undefined) {
          this.system.attributes.hp.value = changes.system.attributes.hp.value;
        }
        if (changes?.name !== undefined) this.name = changes.name;
        this._safePrepareData();
      }
    }

    class FakeActorDelta {
      constructor(syn) {
        this.syntheticActor = syn;
        this.parent = { isLinked: false, baseActor: new FakeActor({ name: syn.name, type: syn.type }) };
        this._delta = {};
      }
      apply() {
        applyCalls++;
        return new FakeActor({ name: this.syntheticActor.name, type: this.syntheticActor.type, system: this.syntheticActor.system });
      }
      updateSyntheticActor() {
        const tmp = this.apply();
        this.syntheticActor.updateSource(tmp.toObject());
      }
      updateSource(changes, options = {}) {
        // Mirrors Foundry v14 ActorDelta#updateSource: injects unchanged name/type, updates syn, then super._updateCommit calls updateSyntheticActor
        const actorChanges = { ...changes, type: changes.type ?? this.syntheticActor.type, name: changes.name ?? this.syntheticActor.name };
        this.syntheticActor.updateSource(actorChanges, options);
        Object.assign(this._delta, changes);
        this.updateSyntheticActor();
        return changes;
      }
    }

    globalThis.CONFIG = { Actor: { documentClass: FakeActor }, ActorDelta: { documentClass: FakeActorDelta } };
    assert.equal(patchActorDeltaSinglePrepare(), true);

    const syn = new FakeActor({ name: "Archmage", type: "npc" });
    const delta = new FakeActorDelta(syn);

    // 1. Safe HP update (even with unchanged name/type injected) skips redundant updateSyntheticActor()
    assert.equal(isSafeResourceOnlyActorChanges(syn, { name: "Archmage", type: "npc", system: { attributes: { hp: { value: 88 } } } }), true);
    assert.equal(isSafeResourceOnlyActorChanges(syn, { name: "Renamed", type: "npc", system: { attributes: { hp: { value: 88 } } } }), false);
    assert.equal(isSafeResourceOnlyActorChanges(syn, { name: "Archmage", type: "npc" }), false, "metadata-only update without resource key is rejected");
    assert.equal(isSafeResourceOnlyActorChanges(syn, { system: { attributes: { hp: { value: null } } } }), false, "null reset-to-base is rejected");

    applyCalls = 0;
    synPrepCalls = 0;
    delta.updateSource({ system: { attributes: { hp: { value: 88 } } } });
    assert.equal(applyCalls, 0, "redundant updateSyntheticActor()/apply() must be skipped on safe resource update");
    assert.equal(synPrepCalls, 1, "syntheticActor still runs 1 final prepareData");
    assert.equal(syn.system.attributes.hp.value, 88);

    // 2. 50% HP crossing and system.favorites skip redundant updateSyntheticActor(), while 0 HP / recursive:false run full sync
    delta.updateSource({ system: { attributes: { hp: { value: 40 } } } });
    assert.equal(applyCalls, 0, "50% HP crossing without bloodied-sensitive effects skips redundant updateSyntheticActor()");

    delta.updateSource({ system: { favorites: [] } });
    assert.equal(applyCalls, 0, "empty system.favorites update skips redundant updateSyntheticActor()");

    delta.updateSource({ system: { attributes: { hp: { value: 0 } } } });
    assert.equal(applyCalls, 1, "0 HP crossing must run full updateSyntheticActor()");

    applyCalls = 0;
    delta.updateSource({ system: { attributes: { hp: { value: 35 } } } }, { recursive: false });
    assert.equal(applyCalls, 1, "recursive:false must run full updateSyntheticActor()");

    applyCalls = 0;
    delta.updateSource({ system: { attributes: { hp: { value: 34 } } } }, { diff: false });
    assert.equal(applyCalls, 1, "diff:false must run full updateSyntheticActor()");

    // 3. Dynamic effect reading attributes.hp (via legacy changes OR v14 system.changes) disables fast path
    syn.effects.push({ disabled: false, changes: null, system: { changes: [{ key: "system.bonuses.mwak.damage", value: "@attributes.hp.value" }] } });
    applyCalls = 0;
    delta.updateSource({ system: { attributes: { hp: { value: 30 } } } });
    assert.equal(applyCalls, 1, "effect referencing @attributes.hp via system.changes must run full updateSyntheticActor()");
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-cpu patchInactiveTokenResetGuard defers _onUpdateBaseActor on inactive scenes and never materializes lazy deltas", async () => {
  const { patchInactiveTokenResetGuard, flushDeferredSceneTokenResets } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevConfig = globalThis.CONFIG;
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    const activeScene = { id: "scAct", documentName: "Scene", tokens: new Map() };
    const inactiveScene = { id: "scInact", documentName: "Scene", tokens: new Map() };
    inactiveScene.tokens[Symbol.iterator] = () => inactiveScene.tokens.values();

    class FakeTokenDoc {
      constructor(id, scene, { lazy = false, apps = {} } = {}) {
        this.id = id;
        this.parent = scene;
        this.isLinked = false;
        this.isLazyDelta = lazy;
        this.apps = {};
        this.resets = 0;
        this.relatedCalls = 0;
        this.deltaAccesses = 0;
        this.synSyncCalls = 0;
        this.colInitCalls = 0;
        this._deltaObj = {
          syntheticActor: { apps, syncedVersion: 0 },
          collections: { items: { initialize: () => { this.colInitCalls++; } } },
          updateSyntheticActor: () => {
            this.synSyncCalls++;
            this._deltaObj.syntheticActor.syncedVersion++;
          }
        };
      }
      get delta() {
        this.deltaAccesses++;
        return this._deltaObj;
      }
      get actor() {
        return this.isLazyDelta ? null : this._deltaObj.syntheticActor;
      }
      reset() { this.resets++; }
      _onRelatedUpdate() { this.relatedCalls++; }
      _onUpdateBaseActor(update, options) {
        if (!this.isLinked && this.delta) {
          this.delta.updateSyntheticActor();
          for (const c of Object.values(this.delta.collections)) c.initialize({ full: true });
        }
        this._onRelatedUpdate(update, options);
      }
    }
    class FakeActor { prepareData() {} }

    const tdInactive = new FakeTokenDoc("t1", inactiveScene);
    const tdInactiveReadDirectly = new FakeTokenDoc("t6", inactiveScene);
    const tdInactiveWithApp = new FakeTokenDoc("t2", inactiveScene, { apps: { "sheet-1": {} } });
    const tdInactiveCombat = new FakeTokenDoc("t3", inactiveScene);
    const tdActiveLazy = new FakeTokenDoc("t4", activeScene, { lazy: true });
    const tdInactiveLazy = new FakeTokenDoc("t5", inactiveScene, { lazy: true });

    for (const td of [tdInactive, tdInactiveReadDirectly, tdInactiveWithApp, tdInactiveCombat, tdInactiveLazy]) inactiveScene.tokens.set(td.id, td);
    activeScene.tokens.set(tdActiveLazy.id, tdActiveLazy);

    globalThis.CONFIG = { Actor: { documentClass: FakeActor }, Token: { documentClass: FakeTokenDoc } };
    globalThis.canvas = { ready: true, scene: activeScene };
    globalThis.game = { combats: [{ combatants: [{ tokenId: "t3", sceneId: "scInact" }] }], scenes: [activeScene, inactiveScene] };

    assert.equal(patchInactiveTokenResetGuard(), true);

    // 1. Inactive scene token without combat or open sheet defers base actor sync
    tdInactive._onUpdateBaseActor({ system: { attributes: { hp: { value: 50 } } } }, {});
    tdInactiveReadDirectly._onUpdateBaseActor({ system: { attributes: { hp: { value: 50 } } } }, {});
    assert.equal(tdInactive.synSyncCalls, 0);
    assert.equal(tdInactive._blDeferredBaseActorUpdate, true);
    assert.equal(tdInactiveReadDirectly.synSyncCalls, 0);

    // 1b. Directly reading `.actor` on a deferred inactive token flushes ONLY that token immediately (including reset)
    const directActor = tdInactiveReadDirectly.actor;
    assert.equal(tdInactiveReadDirectly.synSyncCalls, 1, "reading .actor flushes deferred base-actor sync immediately");
    assert.equal(tdInactiveReadDirectly.colInitCalls, 1);
    assert.equal(tdInactiveReadDirectly.resets, 1, "reading .actor also runs deferred reset so derived data is fresh");
    assert.equal(directActor.syncedVersion, 1, "caller receives freshly synced syntheticActor");
    assert.equal(tdInactiveReadDirectly._blDeferredBaseActorUpdate, false);
    assert.equal(tdInactiveReadDirectly._blDeferredActorReset, false);
    assert.equal(tdInactive.synSyncCalls, 0, "unrelated inactive tokens stay deferred");

    // 2. Inactive token with open sheet runs immediately
    tdInactiveWithApp._onUpdateBaseActor({}, {});
    assert.equal(tdInactiveWithApp.synSyncCalls, 1);

    // 3. Inactive token in combat runs immediately
    tdInactiveCombat._onUpdateBaseActor({}, {});
    assert.equal(tdInactiveCombat.synSyncCalls, 1);

    // 4. Lazy delta tokens NEVER read `.delta` (never accidentally materialize)
    tdActiveLazy._onUpdateBaseActor({}, {});
    assert.equal(tdActiveLazy.deltaAccesses, 0, "active lazy delta must not be materialized by _onUpdateBaseActor");
    assert.equal(tdActiveLazy.relatedCalls, 1);

    tdInactiveLazy._onUpdateBaseActor({}, {});
    assert.equal(tdInactiveLazy.deltaAccesses, 0, "inactive lazy delta must not be materialized");
    assert.equal(tdInactiveLazy._blDeferredActorReset, true);

    // 5. Switching to inactiveScene flushes remaining deferred base-actor sync + collections + reset
    const flushed = flushDeferredSceneTokenResets(inactiveScene);
    assert.equal(flushed, 2, "flushes remaining tdInactive and tdInactiveLazy (tdInactiveReadDirectly already flushed)");
    assert.equal(tdInactive.synSyncCalls, 1);
    assert.equal(tdInactive.colInitCalls, 1);
    assert.equal(tdInactive.resets, 1);
    assert.equal(tdInactive._blDeferredBaseActorUpdate, false);
    assert.equal(tdInactiveReadDirectly.synSyncCalls, 1, "already-flushed token does not double-sync");
    assert.equal(tdInactiveLazy.deltaAccesses, 0, "flushing lazy token still does not materialize delta");
    assert.equal(tdInactiveLazy.resets, 1);
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-cpu patchActorFastResourceReset skips unchanged items on pure status ActiveEffect create/delete while guarding changes and exhaustion", async () => {
  const { patchActorFastResourceReset, isSafeNoItemImpactEffectData } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  let itemInitCalls = 0;
  let itemPrepCalls = 0;

  class FakeEmbeddedCollection extends Map {
    constructor(name, model, source) {
      super();
      this.name = name;
      this.model = model;
      this._source = source;
      this._initialized = true;
    }
    initialize() {
      for (const doc of this.values()) doc._initialize?.();
    }
  }
  class FakeItem {
    constructor(id, type, parent) {
      this.id = id;
      this.type = type;
      this.parent = parent;
      this.effects = new Set();
    }
    _initialize() { itemInitCalls++; }
    _safePrepareData() { itemPrepCalls++; }
    prepareFinalAttributes() {}
  }
  class FakeActor {
    constructor() {
      this.system = { attributes: { hp: { value: 50, max: 50, effectiveMax: 50 } } };
      this.identifiedItems = new Map();
      this.sourcedItems = new Map();
      const src = [];
      this.items = new FakeEmbeddedCollection("items", this, src);
      this.effects = new FakeEmbeddedCollection("effects", this, []);
      for (let i = 0; i < 10; i++) {
        const it = new FakeItem(`i${i}`, "spell", this);
        this.items.set(it.id, it);
        src.push({ _id: it.id });
      }
    }
    updateSource() {}
    _dispatchDescendantDocumentEvents() {}
    reset() {
      this.items.initialize();
      this.effects.initialize();
      this.prepareData();
    }
    prepareData() { this.prepareEmbeddedDocuments(); }
    prepareEmbeddedDocuments() {
      for (const it of this.items.values()) it._safePrepareData();
    }
  }

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = { Actor: { documentClass: FakeActor }, Item: { documentClass: FakeItem } };
    globalThis.foundry = { abstract: { EmbeddedCollection: FakeEmbeddedCollection } };
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    assert.equal(isSafeNoItemImpactEffectData({ type: "condition", changes: null, statuses: ["poisoned"], system: { changes: [] }, flags: { dae: { specialDuration: [] } } }), true, "empty DAE boilerplate flag must still allow fast status path");
    assert.equal(isSafeNoItemImpactEffectData({ type: "base", changes: [], statuses: ["bloodied"], flags: { dae: { stackable: "noneName", showIcon: false, specialDuration: [] } } }), true, "bloodied with DAE boilerplate must allow fast status path");
    assert.equal(isSafeNoItemImpactEffectData({
      type: "base",
      statuses: [],
      system: {
        changes: [
          { key: "system.attributes.movement.speeds.walk", value: 0.5, type: "multiply", conditions: "{}" },
          { key: "attack", value: -1, type: "dnd5e.advantage", conditions: "{}" }
        ]
      },
      flags: { dae: { stackable: "noneName", macroRepeat: "none", specialDuration: [] } }
    }), true, "movement + dnd5e.advantage effect (e.g. Gut Shot) must allow fast path");
    assert.equal(isSafeNoItemImpactEffectData({
      type: "base",
      statuses: [],
      changes: [{ key: "system.attributes.movement.speeds.walk", value: "@abilities.dex.mod", type: "add" }]
    }), false, "formula-driven movement change must not be skipped");
    assert.equal(isSafeNoItemImpactEffectData({ type: "enchantment", changes: [], statuses: ["poisoned"] }), false, "enchantment effect must not be skipped");
    assert.equal(isSafeNoItemImpactEffectData({ type: "condition", changes: [], statuses: ["concentrating"], flags: { dae: { specialDuration: [] } } }), true, "concentrating does not affect non-status-formula item derived data (lazy actor.concentration)");
    assert.equal(isSafeNoItemImpactEffectData({
      type: "condition",
      statuses: ["prone"],
      changes: [
        { key: "system.rolls.attack.mode", type: "add", value: "-1", conditions: {} },
        { key: "flags.midi-qol.grants.advantage.attack.all", type: "custom", value: "checkDistance(workflow.token, workflow.targets.tokens[0], 5)", conditions: {} }
      ],
      flags: { dae: { specialDuration: [] }, "midi-qol": { conditionRules: true } }
    }), true, "midi-qol conditionRules prone effect must allow fast path");
    assert.equal(isSafeNoItemImpactEffectData({
      type: "condition",
      statuses: ["stunned", "incapacitated"],
      changes: [
        { key: "system.abilities.str.save.roll.fail", type: "override", value: "true" },
        { key: "flags.midi-qol.grants.advantage.attack.all", type: "custom", value: "true" }
      ],
      flags: { dae: { autoCreated: true, specialDuration: [] }, "midi-qol": { conditionRules: true } }
    }), true, "midi-qol conditionRules stunned + dae autoCreated must allow fast path");
    assert.equal(isSafeNoItemImpactEffectData({
      type: "base",
      statuses: [],
      changes: [{ key: "system.attributes.ac.bonus", mode: 2, value: "+2" }]
    }), true, "flat AC bonus effect must allow fast path");
    assert.equal(isSafeNoItemImpactEffectData({
      type: "base",
      statuses: [],
      changes: [{ key: "system.attributes.ac.bonus", mode: 2, value: "@abilities.dex.mod" }]
    }), false, "formula-driven AC bonus must not be skipped");
    assert.equal(isSafeNoItemImpactEffectData({
      type: "condition",
      statuses: ["prone"],
      changes: [],
      flags: { "midi-qol": { conditionRules: true, onUseMacroName: "foo" } }
    }), false, "non-boilerplate midi-qol flags must still block fast path");
    assert.equal(isSafeNoItemImpactEffectData({ changes: [], statuses: ["poisoned"], flags: { dae: { specialDuration: ["1Attack"] } } }), false, "DAE-flagged effect must not be skipped");
    assert.equal(isSafeNoItemImpactEffectData({ changes: [{ key: "system.ac", value: "1" }], statuses: ["poisoned"] }), false);
    assert.equal(isSafeNoItemImpactEffectData({ changes: [], statuses: ["exhaustion"] }), false);
    assert.equal(isSafeNoItemImpactEffectData({ changes: [], statuses: [] }), false);
    assert.equal(isSafeNoItemImpactEffectData({ changes: [], statuses: ["poisoned"], flags: { dnd5e: { riders: { effect: ["e1"] } } } }), false);

    assert.equal(patchActorFastResourceReset(), true);
    const actor = new FakeActor();

    // 1. Create clean poisoned status effect -> skips all 10 items
    const poisonedData = { _id: "eff1", type: "condition", changes: null, statuses: ["poisoned"], system: { changes: [] } };
    actor._dispatchDescendantDocumentEvents("preCreate", "effects", [[poisonedData]], actor);
    actor.effects.set("eff1", poisonedData);
    actor.reset();
    actor._dispatchDescendantDocumentEvents("onCreate", "effects", [[poisonedData]], actor);
    assert.equal(itemInitCalls, 0);
    assert.equal(itemPrepCalls, 0);

    // 2. Delete clean poisoned status effect -> skips all 10 items
    actor._dispatchDescendantDocumentEvents("preDelete", "effects", [["eff1"]], actor);
    actor.effects.delete("eff1");
    actor.reset();
    actor._dispatchDescendantDocumentEvents("onDelete", "effects", [[poisonedData]], actor);
    assert.equal(itemInitCalls, 0);
    assert.equal(itemPrepCalls, 0);

    // 2b. Bubbled effect event from an embedded Item (`parent !== actor`) must NOT skip actor items
    const embeddedItem = actor.items.get("i0");
    actor._dispatchDescendantDocumentEvents("preCreate", "effects", [[poisonedData]], embeddedItem);
    actor.reset();
    assert.equal(itemInitCalls, 10, "bubbled item effect create must run full item _initialize");
    assert.equal(itemPrepCalls, 10, "bubbled item effect create must run full item _safePrepareData");

    // 2c. Unsafe `items` update (`name`) invalidates any pending fast-reset and re-prepares all items
    itemInitCalls = 0;
    itemPrepCalls = 0;
    actor._dispatchDescendantDocumentEvents("preCreate", "effects", [[poisonedData]], actor);
    actor._dispatchDescendantDocumentEvents("preUpdate", "items", [[{ _id: "i0", name: "Updated" }]], actor);
    actor.reset();
    assert.equal(itemInitCalls, 10, "unsafe items collection event must invalidate pending fast reset");
    assert.equal(itemPrepCalls, 10, "unsafe items collection event must re-prepare all items");

    // 2d. Safe local `items` update (`system.uses.spent`, `flags.dnd5e.last.*`, `flags.showstopper.statTracker.*`, `system.quantity`)
    // re-initializes and prepares ONLY the updated item (and parent container on quantity change), skipping the rest
    itemInitCalls = 0;
    itemPrepCalls = 0;
    actor._dispatchDescendantDocumentEvents("preUpdate", "items", [[{ _id: "i0", system: { uses: { spent: 1 } } }]], actor);
    actor.reset();
    actor._dispatchDescendantDocumentEvents("onUpdate", "items", [[actor.items.get("i0")]], actor);
    assert.equal(itemInitCalls, 1, "safe item uses.spent update must re-initialize only the dirty item");
    assert.equal(itemPrepCalls, 1, "safe item uses.spent update must re-prepare only the dirty item");

    itemInitCalls = 0;
    itemPrepCalls = 0;
    actor._dispatchDescendantDocumentEvents("preUpdate", "items", [[{ _id: "i1", flags: { dnd5e: { last: { act1: { attackMode: "oneHanded" } } } } }]], actor);
    actor.reset();
    actor._dispatchDescendantDocumentEvents("onUpdate", "items", [[actor.items.get("i1")]], actor);
    assert.equal(itemInitCalls, 1, "safe dnd5e.last flag update must re-initialize only the dirty item");
    assert.equal(itemPrepCalls, 1, "safe dnd5e.last flag update must re-prepare only the dirty item");

    // Quantity change inside a container also marks parent container dirty
    actor.items.get("i2").system = { container: "i3" };
    itemInitCalls = 0;
    itemPrepCalls = 0;
    actor._dispatchDescendantDocumentEvents("preUpdate", "items", [[{ _id: "i2", system: { quantity: 4 } }]], actor);
    actor.reset();
    actor._dispatchDescendantDocumentEvents("onUpdate", "items", [[actor.items.get("i2")]], actor);
    assert.equal(itemInitCalls, 2, "safe item quantity inside container must re-initialize item + parent container");
    assert.equal(itemPrepCalls, 2, "safe item quantity inside container must re-prepare item + parent container");
    delete actor.items.get("i2").system;

    // 3. Create exhaustion effect -> runs full item init & prep
    itemInitCalls = 0;
    itemPrepCalls = 0;
    const exhData = { _id: "eff2", changes: [], statuses: ["exhaustion"], system: { changes: [] } };
    actor._dispatchDescendantDocumentEvents("preCreate", "effects", [[exhData]], actor);
    actor.effects.set("eff2", exhData);
    actor.reset();
    assert.equal(itemInitCalls, 10);
    assert.equal(itemPrepCalls, 10);
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-sheets skips active HP-independent tabs, syncs spell slot .pips in-place, and optimizes ItemListControls sorting/grouping", async () => {
  const {
    createLazyHiddenTabsController,
    isSpellSlotValueOnlyActorRender,
    syncSpellSlotPipsInPlace,
    reorderListChildrenMinimal,
    patchItemListControlsMoveBefore,
    _resetItemListControlsPatchForTests
  } = await import("../scripts/perf-sheets.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevGame = globalThis.game;
  const prevDnd5e = globalThis.dnd5e;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevMerge = PERF_CONFIG.perfSheetRenderMerge;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetItemListControlsPatchForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfSheetRenderMerge = true;

    globalThis.game = {
      i18n: {
        lang: "en",
        has: (k) => k === "DND5E.SpellSlotN.other" || k === "DND5E.SpellSlotN.one",
        localize: (k) => k,
        format: (k, d) => `${k}:${d.n}`
      }
    };

    const makeBtn = (n, cls = "pip") => {
      const attrs = new Map();
      const btn = {
        tagName: "BUTTON",
        type: "button",
        className: cls,
        ariaLabel: "",
        ariaPressed: "false",
        dataset: { n: String(n), action: "togglePip", tooltip: "" },
        parentNode: null,
        getAttribute: (k) => attrs.get(k) ?? null,
        setAttribute: (k, v) => attrs.set(k, String(v)),
        insertAdjacentHTML() {},
        remove() {
          if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        }
      };
      return btn;
    };

    const pipsEl = {
      children: [makeBtn(1), makeBtn(2)],
      querySelectorAll: () => pipsEl.children,
      append(child) { child.parentNode = pipsEl; pipsEl.children.push(child); }
    };
    for (const c of pipsEl.children) c.parentNode = pipsEl;

    const spellsSec = {
      classList: { contains: (c) => c === "tab" || c === "active" },
      ownerDocument: { createElement: () => makeBtn(0) },
      querySelector: (sel) => (sel.includes("system.spells.spell1.value") ? pipsEl : null),
      querySelectorAll: () => []
    };
    const detailsSec = {
      classList: { contains: (c) => c === "tab" },
      querySelector: () => null,
      querySelectorAll: () => []
    };

    const sheet = {
      rendered: true,
      isEditMode: false,
      actor: { limited: false, system: { attributes: { hp: { value: 40 } }, spells: { spell1: { value: 3, max: 2, override: null } } } },
      tabGroups: { primary: "spells" },
      constructor: { TABS: [{ tab: "details" }, { tab: "spells" }] },
      element: {
        classList: { contains: () => false },
        querySelector: (sel) => {
          if (sel.includes('"spells"')) return spellsSec;
          if (sel.includes('"details"')) return detailsSec;
          return null;
        }
      }
    };

    const ctrl = createLazyHiddenTabsController({ isEnabled: () => true });

    // 1. Active spells tab is skipped on positive HP-only update
    const hpOpts = { renderContext: "updateActor", renderData: { system: { attributes: { hp: { value: 40 } } } }, parts: ["sidebar", "details", "spells"] };
    ctrl.filterRenderParts(sheet, hpOpts, false);
    assert.deepEqual(hpOpts.parts, ["sidebar"], "active spells tab skipped cleanly on positive HP-only update");
    assert.equal(ctrl.hasDirtyTab(sheet, "spells"), false);

    // 2. When HP drops to 0, active spells tab is NOT skipped
    sheet.actor.system.attributes.hp.value = 0;
    const hpZeroOpts = { renderContext: "updateActor", renderData: { system: { attributes: { hp: { value: 0 } } } }, parts: ["sidebar", "spells"] };
    ctrl.filterRenderParts(sheet, hpZeroOpts, false);
    assert.deepEqual(hpZeroOpts.parts, ["sidebar", "spells"], "0 HP must not skip active tab");
    sheet.actor.system.attributes.hp.value = 40;

    // 3. Spell slot value-only update syncs .pips in place (adding temp slot #3) and skips spells part
    const slotOpts = { renderContext: "updateActor", renderData: { system: { spells: { spell1: { value: 3 } } } }, parts: ["sidebar", "spells"] };
    assert.equal(isSpellSlotValueOnlyActorRender(slotOpts), true);
    assert.equal(isSpellSlotValueOnlyActorRender({ renderContext: "updateActor", renderData: { system: { spells: { spell1: { value: 3, max: 4 } } } } }), false);
    ctrl.filterRenderParts(sheet, slotOpts, false);
    assert.deepEqual(slotOpts.parts, ["sidebar"], "spells tab skipped after in-place .pips sync");
    assert.equal(pipsEl.children.length, 3, "temp 3rd slot button created");
    assert.equal(pipsEl.children[0].className, "pip filled");
    assert.equal(pipsEl.children[2].className, "pip filled tmp");
    assert.equal(pipsEl.children[2].ariaPressed, "true");

    // Reducing back to 1 removes temp slot #3 and updates #2 to empty
    sheet.actor.system.spells.spell1.value = 1;
    assert.equal(syncSpellSlotPipsInPlace(sheet, { spell1: { value: 1 } }), true);
    assert.equal(pipsEl.children.length, 2);
    assert.equal(pipsEl.children[0].className, "pip filled");
    assert.equal(pipsEl.children[1].className, "pip");
    assert.equal(pipsEl.children[1].ariaPressed, "false");

    // Edit mode & antimagic & 0/0 empty section bail out to vanilla render
    sheet.isEditMode = true;
    assert.equal(syncSpellSlotPipsInPlace(sheet, { spell1: { value: 1 } }), false);
    sheet.isEditMode = false;

    sheet.actor.statuses = new Set(["antimagic"]);
    assert.equal(syncSpellSlotPipsInPlace(sheet, { spell1: { value: 1 } }), false, "antimagic must fall back to vanilla render");
    sheet.actor.statuses = new Set();

    pipsEl.closest = () => ({ querySelector: () => null });
    sheet.actor.system.spells.spell1 = { value: 0, max: 0, override: null };
    assert.equal(syncSpellSlotPipsInPlace(sheet, { spell1: { value: 0 } }), false, "0/0 empty temporary slot section must fall back to vanilla render");
    delete pipsEl.closest;
    sheet.actor.system.spells.spell1 = { value: 1, max: 2, override: null };

    // 4. ItemListControlsElement nested _applyGrouping -> _applySorting uses moveBefore & restores ol.append cleanly
    const makeListNode = (id) => ({ id, nodeType: 1, isConnected: true, parentElement: null, nextElementSibling: null, getRootNode: () => "doc" });
    let moveBeforeCalls = 0;
    const olProto = {
      get firstElementChild() { return this.children[0] ?? null; },
      _relink() {
        for (let i = 0; i < this.children.length; i++) {
          this.children[i].parentElement = this;
          this.children[i].nextElementSibling = this.children[i + 1] ?? null;
        }
      },
      moveBefore(el, ref) {
        moveBeforeCalls++;
        this.insertBefore(el, ref);
      },
      insertBefore(el, ref) {
        this.children = this.children.filter((c) => c !== el);
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx === -1) this.children.push(el);
        else this.children.splice(idx, 0, el);
        this._relink();
      },
      append(...els) { for (const el of els) this.insertBefore(el, null); }
    };
    const makeOl = (items) => {
      const ol = Object.create(olProto);
      ol.isConnected = true;
      ol.children = [...items];
      ol.getRootNode = () => "doc";
      ol._relink();
      return ol;
    };

    const a = makeListNode("a");
    const b = makeListNode("b");
    const c = makeListNode("c");
    const foreign = makeListNode("foreign");
    const ol = makeOl([a, b, c]);

    // Already ordered -> 0 DOM mutations
    assert.equal(reorderListChildrenMinimal(ol, [a, b, c]), 0);
    assert.equal(moveBeforeCalls, 0);

    // Equal-length list containing a foreign child must preserve append-to-end semantics ([foreign, a, b])
    const foreignOl = makeOl([foreign, a]);
    reorderListChildrenMinimal(foreignOl, [a, b]);
    assert.deepEqual(foreignOl.children.map((x) => x.id), ["foreign", "a", "b"], "equal-length foreign child must remain before appended items");

    // Nested _applyGrouping -> _applySorting reversing order must actually sort via moveBefore & clean own `append`
    class FakeIlc {
      constructor(list) { this.list = list; }
      _applyGrouping() {
        ol.append(a);
        ol.append(b);
        ol.append(c);
        this._applySorting();
      }
      _applySorting() {
        ol.append(c);
        ol.append(b);
        ol.append(a);
      }
    }
    globalThis.dnd5e = { applications: { components: { ItemListControlsElement: FakeIlc } } };
    assert.equal(patchItemListControlsMoveBefore(), true);

    const ilc = new FakeIlc({ querySelectorAll: () => [ol] });
    ilc._applyGrouping();
    assert.deepEqual(ol.children.map((x) => x.id), ["c", "b", "a"], "nested _applyGrouping -> _applySorting must apply new sort order");
    assert.ok(moveBeforeCalls > 0, "reordering must use atomic moveBefore when available");
    assert.equal(Object.prototype.hasOwnProperty.call(ol, "append"), false, "temporary own `append` interceptor must be deleted in finally");

    // Aborted _applySorting (multi-arg append mid-pass) must flush buffered items BEFORE the multi-arg append
    const d = makeListNode("d");
    const abortList = makeOl([d, c, b, a]);
    _resetWrapperRegistryForTests();
    _resetItemListControlsPatchForTests();
    class FakeAbortIlc {
      constructor(list) { this.list = list; }
      _applyGrouping() {}
      _applySorting() {
        abortList.append(a);
        abortList.append(b);
        abortList.append(c, d);
      }
    }
    globalThis.dnd5e = { applications: { components: { ItemListControlsElement: FakeAbortIlc } } };
    assert.equal(patchItemListControlsMoveBefore(), true);
    new FakeAbortIlc({ querySelectorAll: () => [abortList] })._applySorting();
    assert.deepEqual(abortList.children.map((x) => x.id), ["a", "b", "c", "d"], "aborted _applySorting must preserve exact chronological order");
  } finally {
    _resetWrapperRegistryForTests();
    _resetItemListControlsPatchForTests();
    globalThis.game = prevGame;
    globalThis.dnd5e = prevDnd5e;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfSheetRenderMerge = prevMerge;
  }
});

test("perf-cpu ephemeral pre-create TokenDocument avoids ActorDelta.apply until syntheticActor is actually requested", async () => {
  const {
    isEmptyDeltaSource,
    isEphemeralPreCreateTokenDoc,
    patchInactiveTokenResetGuard,
    patchActorDeltaSinglePrepare
  } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  let applyCalls = 0;
  let reinitCollectionCalls = 0;

  class FakeEmbCollectionDelta {
    constructor(model, source = []) {
      this.model = model;
      this._source = source;
      this.size = 0;
      this._initialized = false;
    }
    initialize({ full = false } = {}) {
      if (full) reinitCollectionCalls++;
      void this.model.syntheticActor;
      this._initialized = true;
    }
  }

  class FakeActor {
    constructor(id = "base1", type = "npc") {
      this.id = id;
      this.type = type;
      this.effects = [];
    }
    prepareData() {}
  }

  class FakeActorDelta {
    constructor(source, parent) {
      this._source = source ?? { _id: null, name: null, type: null, img: null, system: {}, items: [], effects: [], ownership: null, flags: {} };
      this.parent = parent;
      this.collections = { items: new FakeEmbCollectionDelta(this, this._source.items ?? []) };
      this._createSyntheticActor();
      this._initialize();
    }
    _createSyntheticActor({ reinitializeCollections = false } = {}) {
      Object.defineProperty(this, "syntheticActor", { value: this.apply(), configurable: true });
      if (reinitializeCollections) {
        for (const c of Object.values(this.collections)) c.initialize({ full: true });
      }
    }
    _initialize() {
      for (const c of Object.values(this.collections)) c.initialize();
      if (!this.parent.isLinked && this.syntheticActor?.id !== this.parent.actorId) {
        this._createSyntheticActor({ reinitializeCollections: true });
      }
    }
    updateSource(changes) { return changes; }
    updateSyntheticActor() {}
    apply() {
      applyCalls++;
      return new FakeActor(this.parent.actorId, "npc");
    }
  }

  class FakeTokenDoc {
    static _preventActorDeltaAccess = false;
    constructor({ id = null, actorId = "base1", isLinked = false, baseActor = null, deltaSrc = null, scene = { documentName: "Scene", isView: true } } = {}) {
      this.id = id;
      this.actorId = actorId;
      this.isLinked = isLinked;
      this.baseActor = baseActor;
      this.parent = scene;
      this._source = { delta: deltaSrc };
      this._object = null;
      Object.defineProperty(this, "delta", {
        configurable: true,
        get: () => {
          const val = new FakeActorDelta(this._source.delta, this);
          Object.defineProperty(this, "delta", { value: val, configurable: true, writable: true });
          return val;
        }
      });
    }
    get isLazyDelta() {
      return !this.isLinked && Boolean(Object.getOwnPropertyDescriptor(this, "delta")?.get);
    }
    get actor() {
      if (this.isLinked) return this.baseActor;
      if (this.isLazyDelta && FakeTokenDoc._preventActorDeltaAccess) return null;
      return this.delta?.syntheticActor ?? null;
    }
    reset() {}
    prepareData() {
      if (this.isLazyDelta && this.actor) return;
      this.name ||= this.actor?.name || "Unknown";
    }
    _onUpdateBaseActor() {}
  }

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = {
      Actor: { documentClass: FakeActor },
      ActorDelta: { documentClass: FakeActorDelta },
      Token: { documentClass: FakeTokenDoc }
    };
    globalThis.foundry = {
      documents: { Actor: FakeActor, ActorDelta: FakeActorDelta, TokenDocument: FakeTokenDoc },
      abstract: { EmbeddedCollectionDelta: FakeEmbCollectionDelta }
    };
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    assert.equal(isEmptyDeltaSource(null), true);
    assert.equal(isEmptyDeltaSource({ _id: null, name: null, system: {}, items: [], effects: [], flags: {} }), true);
    assert.equal(isEmptyDeltaSource({ name: "Renamed" }), false);
    assert.equal(isEmptyDeltaSource({ name: "Renamed", img: "a.webp" }, { allowNameImg: true }), true);
    assert.equal(isEmptyDeltaSource({ system: { attributes: { hp: { value: 5 } } } }, { allowNameImg: true }), false);

    assert.equal(patchInactiveTokenResetGuard(), true);
    assert.equal(patchActorDeltaSinglePrepare(), true);

    const baseActor = new FakeActor("base1", "npc");
    baseActor.name = "Abjurer Archmage";
    const preTd = new FakeTokenDoc({ id: null, baseActor });
    preTd.name = "";
    preTd._source.name = "";
    assert.equal(isEphemeralPreCreateTokenDoc(preTd), true);

    // 1. prepareData() + reading td.delta.img (like cs-hero-box): 0 apply() calls,
    //    AND prepareBaseData sees baseActor (so name is derived from baseActor, not "Unknown", and global _preventActorDeltaAccess stays false).
    //    Explicit external `preTd.actor` reads (e.g. preCreateToken hooks) must still materialize syntheticActor instead of mutating world baseActor!
    preTd.prepareData();
    assert.equal(preTd.name, "Abjurer Archmage", "prepareData must derive missing token name from baseActor rather than Unknown");
    assert.equal(FakeTokenDoc._preventActorDeltaAccess, false, "prepareData must not leak global _preventActorDeltaAccess");
    assert.equal(preTd.delta._source.img, null, "reading token.delta must construct lazy ActorDelta without calling apply()");
    assert.equal(applyCalls, 0, "0 ActorDelta.apply calls across prepareData and delta read");
    assert.equal(preTd.delta.collections.items._initialized, true, "empty EmbeddedCollectionDelta must still mark _initialized=true");

    // 2. Subsequent prepareData() after name/img delta update must NOT wake lazy syntheticActor AND must preserve delta.name when _source.name is empty
    preTd.name = "";
    preTd._source.delta = { name: "Archmage #1", img: "tok.webp" };
    preTd.prepareData();
    assert.equal(applyCalls, 0, "prepareData with name/img-only delta must not wake lazy syntheticActor");
    assert.equal(preTd.name, "Archmage #1", "prepareData must reflect delta.name when token _source.name is empty");

    // 2a. Explicit external read of `token.actor` (e.g. preCreateToken hook rolling HP) must NOT leak world baseActor
    const extTd = new FakeTokenDoc({ id: null, baseActor });
    const extActor = extTd.actor;
    assert.notEqual(extActor, baseActor, "external token.actor read must return syntheticActor, never world baseActor");
    assert.equal(applyCalls, 1, "external token.actor read materializes ActorDelta once");
    applyCalls = 0;
    reinitCollectionCalls = 0;

    // 2b. Mutating a lazy ActorDelta to have non-empty items and calling _initialize() must NOT crash with getEmbeddedCollection TypeError
    const itemsTd = new FakeTokenDoc({ id: null, baseActor });
    const itemsDelta = itemsTd.delta;
    itemsDelta._source.items = [{ _id: "aaaaaaaaaaaaaaaa", name: "Wand", type: "loot" }];
    itemsDelta.collections.items._source = itemsDelta._source.items;
    itemsDelta.collections.items.initialize = function ({ full = false } = {}) {
      if (full) reinitCollectionCalls++;
      const sc = this.model.syntheticActor?.getEmbeddedCollection?.("items");
      if (this.model.syntheticActor && typeof this.model.syntheticActor.getEmbeddedCollection !== "function") {
        throw new TypeError("this.model.syntheticActor?.getEmbeddedCollection is not a function");
      }
      this._initialized = true;
      return sc;
    };
    FakeActor.prototype.getEmbeddedCollection = function () { return new Map(); };
    itemsDelta._initialize();
    assert.equal(applyCalls, 1, "non-empty lazy ActorDelta._initialize() must materialize syntheticActor cleanly without throwing");
    assert.equal(itemsDelta.collections.items._initialized, true);

    // 3. Explicit read of delta.syntheticActor materializes exactly once with reinitializeCollections=true
    const syn = preTd.delta.syntheticActor;
    assert.ok(syn instanceof FakeActor);
    assert.equal(applyCalls, 2);
    assert.equal(reinitCollectionCalls, 2);
    assert.equal(preTd.delta.syntheticActor, syn, "subsequent reads return cached value property without re-applying");
    assert.equal(applyCalls, 2);

    // 4. Persisted token (non-null id) and mechanical delta must materialize normally
    const persistedTd = new FakeTokenDoc({ id: "tok1", baseActor });
    assert.equal(isEphemeralPreCreateTokenDoc(persistedTd), false);
    persistedTd.prepareData();
    assert.equal(applyCalls, 3, "persisted token must materialize ActorDelta normally");

    const mechTd = new FakeTokenDoc({ id: null, baseActor, deltaSrc: { system: { attributes: { hp: { value: 12 } } } } });
    assert.equal(isEphemeralPreCreateTokenDoc(mechTd), false);
    assert.ok(mechTd.actor instanceof FakeActor);
    assert.equal(applyCalls, 4, "pre-create token with mechanical delta must materialize normally");

    const previewTd = new FakeTokenDoc({ id: null, baseActor });
    previewTd._object = { isPreview: true };
    assert.equal(isEphemeralPreCreateTokenDoc(previewTd), false);
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-cpu fast resource reset accepts flags.showstopper.statTracker and skips passive transfer-effect items while preserving conditional ones", async () => {
  const { isSafeResourceOnlyActorChanges, patchActorFastResourceReset } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  let passiveTransferInits = 0;
  let passiveTransferPreps = 0;

  class FakeItem {
    constructor(id, type, parent, effects = []) {
      this.id = id;
      this.type = type;
      this.parent = parent;
      this.effects = new Set(effects);
    }
    _initialize() {
      if (this.id === "passive_feat") passiveTransferInits++;
    }
    _safePrepareData() {
      if (this.id === "passive_feat") passiveTransferPreps++;
    }
  }
  class FakeEmbeddedCollection extends Map {
    constructor(name, model, src) {
      super();
      this.name = name;
      this.model = model;
      this._source = src;
      this._initialized = true;
    }
    initialize() {
      for (const doc of this.values()) doc._initialize();
    }
  }
  class FakeActor {
    constructor() {
      this.name = "Hero";
      this.type = "character";
      this.system = { attributes: { hp: { value: 60, max: 64, effectiveMax: 64 } } };
      this.effects = [];
      this.identifiedItems = new Map();
      this.sourcedItems = new Map();
      const src = [];
      this.items = new FakeEmbeddedCollection("items", this, src);
      const pf = new FakeItem("passive_feat", "feat", this, [
        { transfer: true, disabled: false, changes: [{ key: "system.attributes.init.bonus", value: "@prof" }] }
      ]);
      this.items.set(pf.id, pf);
      src.push({ _id: pf.id });
      for (let i = 0; i < 9; i++) {
        const it = new FakeItem(`it${i}`, "weapon", this);
        this.items.set(it.id, it);
        src.push({ _id: it.id });
      }
    }
    allApplicableEffects() {
      const all = [...this.effects];
      for (const it of this.items.values()) for (const e of it.effects) all.push(e);
      return all;
    }
    updateSource() {}
    reset() {
      this.items.initialize();
      this.prepareData();
    }
    prepareData() {
      this.prepareEmbeddedDocuments();
    }
    prepareEmbeddedDocuments() {
      for (const it of this.items.values()) it._safePrepareData();
    }
  }

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = { Actor: { documentClass: FakeActor }, Item: { documentClass: FakeItem } };
    globalThis.foundry = { abstract: { EmbeddedCollection: FakeEmbeddedCollection } };
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    assert.equal(patchActorFastResourceReset(), true);
    const actor = new FakeActor();

    // Showstopper statTracker flag-only diff must be accepted; unrelated flags must be rejected
    const trackerDiff = {
      _id: "a1",
      _stats: { modifiedTime: 123 },
      flags: { showstopper: { statTracker: { session: { combat: { combats: 10, turns: 12, turnTimeMs: 1500 } } } } }
    };
    assert.equal(isSafeResourceOnlyActorChanges(actor, trackerDiff), true);
    assert.equal(isSafeResourceOnlyActorChanges(actor, { flags: { showstopper: { customBuff: true } } }), false);
    assert.equal(isSafeResourceOnlyActorChanges(actor, { flags: { dnd5e: { lucky: true } } }), false);
    assert.equal(isSafeResourceOnlyActorChanges(actor, { flags: { "midi-qol": { advantage: true } } }), false);

    actor.updateSource(trackerDiff);
    actor.reset();
    assert.equal(passiveTransferInits, 0, "passive transfer-effect feat must skip _initialize during safe resource reset");
    assert.equal(passiveTransferPreps, 0, "passive transfer-effect feat must skip _safePrepareData during safe resource reset");

    // Adding a conditional effect must disable the fast path and force full re-init
    actor.items.get("passive_feat").effects.add({ transfer: true, disabled: false, system: { condition: "hp.pct < 50" } });
    actor.updateSource(trackerDiff);
    actor.reset();
    assert.equal(passiveTransferInits, 1, "conditional transfer effect must force full item _initialize");
    assert.equal(passiveTransferPreps, 1, "conditional transfer effect must force full item _safePrepareData");
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-sheets lazy first-render defers hidden tabs in exact DOM order and guards subclass _onRender hooks", async () => {
  const { patchActorSheetLazyHiddenTabs, _resetLazyHiddenTabsForTests } = await import("../scripts/perf-sheets.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevDnd5e = globalThis.dnd5e;
  const prevDoc = globalThis.document;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevMerge = PERF_CONFIG.perfSheetRenderMerge;

  const renderedPartsLog = [];
  const subHookCalls = { createInv: 0, attunement: 0, spellbook: 0 };
  const tabRenderCalls = [];

  class FakeBaseActorSheet {
    static TABS = {
      primary: {
        initial: "features",
        tabs: [{ id: "features" }, { id: "inventory" }, { id: "spells" }, { id: "biography" }]
      }
    };
    static PARTS = {
      header: { template: "h.hbs" },
      features: { template: "f.hbs" },
      inventory: { template: "i.hbs" },
      spells: { template: "s.hbs" },
      biography: { template: "b.hbs" }
    };
    constructor({ limited = false, classes = ["dnd5e2", "sheet", "actor"] } = {}) {
      this.actor = { limited };
      this.options = { classes };
      this.tabGroups = { primary: "features" };
      this.rendered = false;
      this.minimized = false;
      this.element = { classList: { contains: (c) => classes.includes(c) }, querySelector: () => null, querySelectorAll: () => [] };
    }
    async _configureRenderOptions(options) {
      if (!options.parts) options.parts = Object.keys(this.constructor.PARTS);
    }
    async _renderHTML(_ctx, options) {
      renderedPartsLog.push([...options.parts]);
      const out = {};
      for (const p of options.parts) out[p] = { tagName: "SECTION", dataset: { applicationPart: p }, rendered: true };
      return out;
    }
    _replaceHTML() {}
    async _onRender() {}
    _renderCreateInventory() { subHookCalls.createInv++; }
    _renderAttunement() { subHookCalls.attunement++; }
    _renderSpellbook() { subHookCalls.spellbook++; }
    changeTab(tab) { this.tabGroups.primary = tab; }
    render(opts) { tabRenderCalls.push(opts); return Promise.resolve(this); }
  }

  class FakeNPCActorSheet extends FakeBaseActorSheet {
    async _onRender(ctx, opts) {
      await super._onRender(ctx, opts);
      // Subclass hooks run AFTER super._onRender() finishes — must still see skipped/dirty parts!
      this._renderCreateInventory();
      this._renderAttunement(ctx, opts);
      this._renderSpellbook(ctx, opts);
    }
  }

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetLazyHiddenTabsForTests();
    globalThis.dnd5e = { applications: { actor: { BaseActorSheet: FakeBaseActorSheet } } };
    globalThis.document = {
      createElement(tag) {
        return { tagName: tag.toUpperCase(), className: "", dataset: {} };
      }
    };
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfSheetRenderMerge = true;

    assert.equal(patchActorSheetLazyHiddenTabs(), true);

    const npc = new FakeNPCActorSheet();
    const firstOpts = { isFirstRender: true };
    await npc._configureRenderOptions(firstOpts);
    const res = await npc._renderHTML({}, firstOpts);

    // Only header + active tab ("features") should have been rendered by Handlebars
    assert.deepEqual(renderedPartsLog[0], ["header", "features"]);
    // Output keys must preserve exact PARTS order with placeholder <section class="tab"> for deferred tabs
    assert.deepEqual(Object.keys(res), ["header", "features", "inventory", "spells", "biography"]);
    assert.equal(res.inventory.tagName, "SECTION");
    assert.equal(res.inventory.className, "tab");
    assert.equal(res.inventory.dataset.applicationPart, "inventory");
    assert.equal(res.spells.dataset.tab, "spells");

    // Subclass _onRender calls _renderCreateInventory / _renderAttunement / _renderSpellbook AFTER super._onRender
    npc.rendered = true;
    await npc._onRender({}, firstOpts);
    assert.equal(subHookCalls.createInv, 0, "deferred inventory must skip _renderCreateInventory on first render");
    assert.equal(subHookCalls.attunement, 0, "deferred inventory must skip _renderAttunement on first render");
    assert.equal(subHookCalls.spellbook, 0, "deferred spells must skip _renderSpellbook on first render");

    // Switching to "spells" triggers lazy render({ parts: ["spells"] }) and clears dirty flag
    npc.changeTab("spells", "primary");
    assert.deepEqual(tabRenderCalls, [{ parts: ["spells"] }]);

    const spellsOpts = { isFirstRender: false, parts: ["spells"] };
    await npc._configureRenderOptions(spellsOpts);
    await npc._renderHTML({}, spellsOpts);
    await npc._onRender({}, spellsOpts);
    assert.equal(subHookCalls.spellbook, 1, "rendering spells on tab switch must run _renderSpellbook");
    assert.equal(subHookCalls.createInv, 0, "inventory still deferred -> must still skip _renderCreateInventory");

    // Tidy5e sheets and limited actors must bypass first-render tab deferral completely
    const tidy = new FakeNPCActorSheet({ classes: ["tidy5e-sheet"] });
    const tidyOpts = { isFirstRender: true };
    await tidy._configureRenderOptions(tidyOpts);
    await tidy._renderHTML({}, tidyOpts);
    assert.deepEqual(renderedPartsLog.at(-1), ["header", "features", "inventory", "spells", "biography"]);
  } finally {
    _resetWrapperRegistryForTests();
    _resetLazyHiddenTabsForTests();
    globalThis.dnd5e = prevDnd5e;
    globalThis.document = prevDoc;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfSheetRenderMerge = prevMerge;
  }
});

test("perf-sheets lazy first-render preserves CharacterActorSheet/VehicleActorSheet ContextMenu5e stubs and guards GroupActorSheet._renderInventoryToggle", async () => {
  const { patchActorSheetLazyHiddenTabs, _resetLazyHiddenTabsForTests } = await import("../scripts/perf-sheets.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevDnd5e = globalThis.dnd5e;
  const prevDoc = globalThis.document;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevMerge = PERF_CONFIG.perfSheetRenderMerge;

  const makeEl = (tag) => {
    const children = [];
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      _tagLower: tag.toLowerCase(),
      dataset: {},
      children,
      hidden: false,
      parentNode: null,
      get className() { return Array.from(classes).join(" "); },
      set className(v) { classes.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c); },
      classList: {
        contains: (c) => classes.has(c),
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => (force ? classes.add(c) : classes.delete(c))
      },
      appendChild(ch) {
        ch.parentNode = el;
        children.push(ch);
        return ch;
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
      },
      querySelector(sel) {
        for (const ch of children) {
          if (sel === `[data-tab="${ch.dataset.tab}"]`) return ch;
          if (sel === `[data-application-part="${ch.dataset.applicationPart}"]`) return ch;
          if (sel === ch._tagLower) return ch;
          if (sel === ".inventory-element" && ch.classList.contains("inventory-element")) return ch;
          if (sel === ".inventory-element .currency > .split-button" && ch.dataset.isSplitButton) return ch;
          const mTabInv = /^\[data-tab="([^"]+)"\]\s+(.+)$/.exec(sel);
          if (mTabInv && ch.dataset.tab === mTabInv[1]) return ch.querySelector(mTabInv[2]);
          const nested = ch.querySelector(sel);
          if (nested) return nested;
        }
        return null;
      },
      querySelectorAll() { return []; }
    };
    return el;
  };

  let charFoundFeatStub = false;
  let charFoundInvStub = false;
  let vehFoundCargoStub = false;
  let groupToggleRuns = 0;

  class FakeBase {
    static TABS = [{ tab: "details" }, { tab: "features" }, { tab: "inventory" }];
    static PARTS = {
      header: { template: "h.hbs" },
      details: { template: "d.hbs" },
      features: { template: "f.hbs" },
      inventory: { template: "i.hbs" }
    };
    constructor(initialTab = "details") {
      this.actor = { limited: false };
      this.inventorySource = this.actor;
      this.options = { classes: ["dnd5e2"], elements: { inventory: "dnd5e-inventory" } };
      this.tabGroups = { primary: initialTab };
      this.rendered = false;
      this.minimized = false;
      this.element = makeEl("div");
    }
    async _configureRenderOptions(options) {
      if (!options.parts) options.parts = Object.keys(this.constructor.PARTS);
    }
    async _renderHTML(_ctx, options) {
      const out = {};
      for (const p of options.parts) {
        const sec = makeEl("section");
        sec.dataset.applicationPart = p;
        sec.dataset.tab = p;
        out[p] = sec;
      }
      return out;
    }
    _replaceHTML(result) {
      for (const el of Object.values(result)) this.element.appendChild(el);
    }
    async _onFirstRender() {}
    async _onRender() {}
    changeTab(tab) { this.tabGroups.primary = tab; }
    render() { return Promise.resolve(this); }
  }

  class FakeCharSheet extends FakeBase {
    async _onFirstRender(ctx, opts) {
      await super._onFirstRender(ctx, opts);
      charFoundFeatStub = Boolean(this.element.querySelector('[data-tab="features"] dnd5e-inventory'));
      charFoundInvStub = Boolean(this.element.querySelector('[data-tab="inventory"] dnd5e-inventory'));
    }
  }

  class FakeVehSheet extends FakeBase {
    static TABS = [{ tab: "effects" }, { tab: "inventory" }];
    static PARTS = { header: { template: "h.hbs" }, effects: { template: "e.hbs" }, inventory: { template: "i.hbs" } };
    async _onFirstRender(ctx, opts) {
      await super._onFirstRender(ctx, opts);
      vehFoundCargoStub = Boolean(this.element.querySelector('[data-tab="inventory"] .inventory-element'));
    }
  }

  class FakeGroupSheet extends FakeBase {
    static TABS = [{ tab: "members" }, { tab: "inventory" }];
    static PARTS = { header: { template: "h.hbs" }, members: { template: "m.hbs" }, inventory: { template: "i.hbs" } };
    _renderInventoryToggle() {
      groupToggleRuns++;
      const btn = makeEl("div");
      btn.dataset.isSplitButton = "1";
      this.element.appendChild(btn);
    }
  }

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetLazyHiddenTabsForTests();
    globalThis.dnd5e = {
      applications: {
        actor: {
          BaseActorSheet: FakeBase,
          CharacterActorSheet: FakeCharSheet,
          VehicleActorSheet: FakeVehSheet,
          GroupActorSheet: FakeGroupSheet
        }
      }
    };
    globalThis.document = { createElement: makeEl };
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfSheetRenderMerge = true;

    assert.equal(patchActorSheetLazyHiddenTabs(), true);

    // 1. CharacterActorSheet: stubs exist during _onFirstRender (so ContextMenu5e binds) and are removed afterward
    const cs = new FakeCharSheet("details");
    const opts1 = { isFirstRender: true };
    await cs._configureRenderOptions(opts1);
    const res1 = await cs._renderHTML({}, opts1);
    cs._replaceHTML(res1);
    await cs._onFirstRender({}, opts1);
    assert.equal(charFoundFeatStub, true, "CharacterActorSheet._onFirstRender must see features dnd5e-inventory stub");
    assert.equal(charFoundInvStub, true, "CharacterActorSheet._onFirstRender must see inventory dnd5e-inventory stub");
    assert.equal(cs.element.querySelector('[data-tab="features"] dnd5e-inventory'), null, "temporary stub must be removed after _onFirstRender");
    assert.equal(cs.element.querySelector('[data-tab="inventory"] dnd5e-inventory'), null, "temporary inventory stub must be removed before Gridventory hooks");

    // 2. VehicleActorSheet opened on non-inventory tab: stub exists during _onFirstRender and is removed afterward
    const vs = new FakeVehSheet("effects");
    const opts2 = { isFirstRender: true };
    await vs._configureRenderOptions(opts2);
    const res2 = await vs._renderHTML({}, opts2);
    vs._replaceHTML(res2);
    await vs._onFirstRender({}, opts2);
    assert.equal(vehFoundCargoStub, true, "VehicleActorSheet._onFirstRender must see inventory .inventory-element stub");
    assert.equal(vs.element.querySelector('[data-tab="inventory"] .inventory-element'), null, "temporary cargo stub must be removed after _onFirstRender");

    // 3. GroupActorSheet._renderInventoryToggle skipped when inventory is deferred or split-button already exists
    const gs = new FakeGroupSheet("members");
    const opts3 = { isFirstRender: true };
    await gs._configureRenderOptions(opts3);
    const res3 = await gs._renderHTML({}, opts3);
    gs._replaceHTML(res3);
    gs.inventorySource = { id: "vehicle1" };
    gs._renderInventoryToggle();
    assert.equal(groupToggleRuns, 0, "deferred inventory must skip _renderInventoryToggle");
    assert.equal(gs.element.classList.contains("vehicle-inventory"), true, "vehicle-inventory class still stays synced");

    // Render inventory once -> runs once; re-calling without re-replacing inventory must NOT duplicate split-button
    gs.rendered = true;
    gs.changeTab("inventory");
    const opts4 = { isFirstRender: false, parts: ["inventory"] };
    await gs._configureRenderOptions(opts4);
    gs._renderInventoryToggle();
    assert.equal(groupToggleRuns, 1);
    gs._renderInventoryToggle();
    assert.equal(groupToggleRuns, 1, "existing .split-button must prevent duplicate insertion");
  } finally {
    _resetWrapperRegistryForTests();
    _resetLazyHiddenTabsForTests();
    globalThis.dnd5e = prevDnd5e;
    globalThis.document = prevDoc;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfSheetRenderMerge = prevMerge;
  }
});

test("hasVisibleTokenVoidMesh and syncVideoTextureCulling account for TokenConfig _configPreview clones", async () => {
  const { hasVisibleTokenVoidMesh, syncVideoTextureCulling, restoreCulledVideos } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");

  const prevCanvas = globalThis.canvas;
  const prevDoc = globalThis.document;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevVid = PERF_CONFIG.perfVideoCulling;

  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfVideoCulling = true;
    globalThis.document = { hidden: false };

    let paused = false;
    let playCalls = 0;
    let pauseCalls = 0;
    const videoEl = {
      tagName: "VIDEO",
      muted: true,
      volume: 0,
      ended: false,
      get paused() { return paused; },
      pause() { paused = true; pauseCalls++; },
      play() { paused = false; playCalls++; return Promise.resolve(); }
    };
    const sharedTex = { baseTexture: { resource: { source: videoEl } } };

    // Original token is hidden while TokenConfig is open, and its config preview sits in `_configPreview`
    const origTok = {
      destroyed: false,
      visible: false,
      renderable: true,
      worldAlpha: 1,
      x: 100,
      y: 100,
      w: 140,
      h: 140,
      voidMesh: { destroyed: false, visible: true, renderable: true },
      mesh: { visible: false, renderable: true, worldAlpha: 1, texture: sharedTex }
    };
    const configPrevTok = {
      destroyed: false,
      visible: true,
      renderable: true,
      isPreview: true,
      worldAlpha: 1,
      x: 100,
      y: 100,
      w: 140,
      h: 140,
      voidMesh: { destroyed: false, visible: true, renderable: true },
      mesh: { visible: true, renderable: true, worldAlpha: 1, texture: sharedTex }
    };

    globalThis.canvas = {
      ready: true,
      stage: { scale: { x: 1, y: 1 }, pivot: { x: 170, y: 170 } },
      app: { renderer: { screen: { width: 1280, height: 720 } } },
      primary: {},
      tiles: { placeables: [], preview: { children: [] }, _configPreview: { children: [] } },
      tokens: {
        placeables: [origTok],
        preview: { children: [] },
        _configPreview: { children: [configPrevTok] }
      }
    };

    // VoidFilter must stay enabled when a config preview token has a visible voidMesh (prevents solid gray silhouette)
    assert.equal(hasVisibleTokenVoidMesh(), true);

    // Shared video element must NOT be paused while its TokenConfig preview is visible
    const res = syncVideoTextureCulling();
    assert.equal(res.paused, 0);
    assert.equal(pauseCalls, 0);
    assert.equal(paused, false);

    // Once _configPreview closes and original is still invisible, voidMesh becomes false and video pauses
    globalThis.canvas.tokens._configPreview.children = [];
    assert.equal(hasVisibleTokenVoidMesh(), false);
    const res2 = syncVideoTextureCulling();
    assert.equal(res2.paused, 1);
    assert.equal(paused, true);
  } finally {
    restoreCulledVideos();
    globalThis.canvas = prevCanvas;
    globalThis.document = prevDoc;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfVideoCulling = prevVid;
  }
});

test("TextureLoader bypasses PixiJS WorkerManager, evicts hung promiseCache, and caches PIXI.Texture on stall retry", async () => {
  const {
    syncTextureLoaderWorkerMode,
    patchTextureLoaderConcurrency,
    _resetTextureLoaderPatchForTests
  } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevPixi = globalThis.PIXI;
  const prevLw = globalThis.libWrapper;
  const prevLoc = globalThis.location;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevWarn = console.warn;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetTextureLoaderPatchForTests();
    PERF_CONFIG.perfEnabled = true;

    class FakeBaseTexture {
      constructor(src) { this.src = src; this.valid = true; }
    }
    class FakeTexture {
      constructor(bt) { this.baseTexture = bt; this.valid = bt.valid; }
    }

    const cacheMap = new Map();
    const promiseCache = {};
    const loadTexParser = { name: "loadTextures", config: { preferWorkers: true } };

    globalThis.location = { href: "https://example.test/game" };
    globalThis.PIXI = {
      BaseTexture: FakeBaseTexture,
      Texture: FakeTexture,
      Assets: {
        cache: {
          get: (k) => cacheMap.get(k),
          set: (k, v) => cacheMap.set(k, v),
          has: (k) => cacheMap.has(k)
        },
        loader: {
          parsers: [loadTexParser],
          promiseCache
        }
      }
    };

    const setCacheCalls = [];
    class FakeTextureLoader {
      async load(sources, options) { return { sources, options }; }
      async loadTexture(src) {
        if (!src.includes("cacheBust=")) {
          const abs = new URL(src, globalThis.location.href).href;
          promiseCache[abs] = { promise: new Promise(() => {}) };
          return new Promise(() => {});
        }
        const bt = new FakeBaseTexture(src);
        const tex = new FakeTexture(bt);
        cacheMap.set(src, tex);
        return bt;
      }
      setCache(src, asset) { setCacheCalls.push([src, asset]); }
    }

    globalThis.foundry = {
      canvas: { TextureLoader: FakeTextureLoader },
      utils: { getCacheBustURL: (s) => `${s}?cacheBust=1` }
    };

    console.warn = () => {};
    assert.equal(patchTextureLoaderConcurrency({ stallTimeoutMs: 25, retryTimeoutMs: 200 }), true);
    assert.equal(loadTexParser.config.preferWorkers, false, "preferWorkers must be disabled when perfEnabled=true");

    const loader = new FakeTextureLoader();
    const src = "maps/winter/f1_prop_14.webp";
    const abs = new URL(src, globalThis.location.href).href;

    const result = await loader.loadTexture(src);
    assert.ok(result instanceof FakeBaseTexture, "loadTexture returns BaseTexture matching vanilla");
    assert.equal(abs in promiseCache, false, "stalled promiseCache entry must be evicted");

    // PIXI.Assets.cache must hold a PIXI.Texture (with .baseTexture.valid === true), not a bare BaseTexture
    const cached = cacheMap.get(src);
    assert.ok(cached instanceof FakeTexture, "PIXI.Assets.cache[src] must store PIXI.Texture");
    assert.equal(cached.baseTexture.valid, true, "TextureLoader#getCache(src) requires asset.baseTexture.valid");
    assert.equal(setCacheCalls.length, 1);
    assert.equal(setCacheCalls[0][0], src);

    // Toggling perfEnabled off restores original preferWorkers value
    PERF_CONFIG.perfEnabled = false;
    syncTextureLoaderWorkerMode();
    assert.equal(loadTexParser.config.preferWorkers, true);
  } finally {
    console.warn = prevWarn;
    _resetWrapperRegistryForTests();
    _resetTextureLoaderPatchForTests();
    globalThis.foundry = prevFoundry;
    globalThis.PIXI = prevPixi;
    globalThis.libWrapper = prevLw;
    globalThis.location = prevLoc;
    PERF_CONFIG.perfEnabled = prevEn;
  }
});

test("perf-cpu B2/B4: respects dnd5e v6 system.conditions, ch.conditions, statTracker deletions, module flags, and resets scene._availableLevels", async () => {
  const {
    isSafeResourceOnlyActorChanges,
    isSafeNoItemImpactEffectData,
    runScopedSceneReset,
    patchSceneScopedReset
  } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const actor = { system: { attributes: { hp: { value: 30, effectiveMax: 40 } } } };

  // statTracker deletion syntax (-= / ==) and DataFieldOperator (ForcedDeletion) must reject fast-path,
  // while Foundry ForcedReplacement wrapping plain data must allow fast-path
  class FakeForcedDeletion {}
  assert.equal(isSafeResourceOnlyActorChanges(actor, { "flags.showstopper.statTracker.dmg": 5 }), true);
  assert.equal(isSafeResourceOnlyActorChanges(actor, { "flags.showstopper.statTracker.-=dmg": null }), false);
  assert.equal(isSafeResourceOnlyActorChanges(actor, { "flags.showstopper.statTracker.dmg": new FakeForcedDeletion() }), false);
  const prevFoundryOps = globalThis.foundry;
  try {
    const OP_VAL = Symbol("opVal");
    class FakeDataFieldOperator {
      constructor(v) { this[OP_VAL] = v; }
      static get(v) { return v instanceof FakeDataFieldOperator ? v[OP_VAL] : v; }
    }
    class FakeForcedReplacement extends FakeDataFieldOperator {}
    class FakeRealForcedDeletion extends FakeDataFieldOperator {}
    globalThis.foundry = { data: { operators: { DataFieldOperator: FakeDataFieldOperator, ForcedReplacement: FakeForcedReplacement, ForcedDeletion: FakeRealForcedDeletion } } };
    assert.equal(isSafeResourceOnlyActorChanges(actor, {
      flags: { showstopper: { statTracker: { session: new FakeForcedReplacement({ turns: 5 }), lifetime: new FakeForcedReplacement({ damage: { dealt: 42 } }) } } }
    }), true, "ForcedReplacement wrapping plain statTracker data must allow fast-path");
    assert.equal(isSafeResourceOnlyActorChanges(actor, {
      flags: { showstopper: { statTracker: { session: new FakeRealForcedDeletion() } } }
    }), false, "ForcedDeletion on statTracker must reject fast-path");
    assert.equal(isSafeResourceOnlyActorChanges(actor, {
      flags: { showstopper: { statTracker: { session: new FakeForcedReplacement({ nested: new FakeRealForcedDeletion() }) } } }
    }), false, "ForcedReplacement containing nested ForcedDeletion must reject fast-path");
  } finally {
    globalThis.foundry = prevFoundryOps;
  }

  // dnd5e v6 plural `system.conditions`, per-change `conditions`, and third-party module flags must reject safe effect shortcut
  assert.equal(isSafeNoItemImpactEffectData({ type: "base", statuses: ["prone"], changes: [] }), true);
  assert.equal(isSafeNoItemImpactEffectData({ type: "base", statuses: ["prone"], changes: [], system: { conditions: [{ k: "hp" }] } }), false);
  assert.equal(isSafeNoItemImpactEffectData({ type: "base", statuses: ["prone"], changes: [], flags: { "chris-premades": { active: true } } }), false);
  assert.equal(isSafeNoItemImpactEffectData({ type: "base", statuses: ["prone"], changes: [], flags: { "mana-system": { mod: 1 } } }), false);

  // runScopedSceneReset must clear scene._availableLevels when tokens are updated
  const prevConfig = globalThis.CONFIG;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    let fullResetCalls = 0;
    let tokResets = 0;
    const tokDoc = { id: "t1", reset() { tokResets++; } };
    class FakeScene {
      constructor() {
        this.dimensions = { width: 1000, height: 1000 };
        this._availableLevels = new Set(["lvl1"]);
        this.tokens = new Map([["t1", tokDoc]]);
      }
      _dispatchDescendantDocumentEvents() {}
      reset() { fullResetCalls++; }
    }
    globalThis.CONFIG = { Scene: { documentClass: FakeScene } };
    assert.equal(patchSceneScopedReset(), true);
    const sc = new FakeScene();
    sc._dispatchDescendantDocumentEvents("preUpdate", "tokens", [[{ _id: "t1", level: "lvl2" }]], sc);
    sc.reset();
    assert.equal(fullResetCalls, 0);
    assert.equal(tokResets, 1);
    assert.equal(sc._availableLevels, null, "token update scoped reset must invalidate scene._availableLevels");
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-sheets B1/B7: rebindMorphedInventoryListeners binds new controls and lazy tabs respect Gridventory, conditional effects, and sidebar dedup", async () => {
  const {
    rebindMorphedInventoryListeners,
    createLazyHiddenTabsController
  } = await import("../scripts/perf-sheets.mjs");

  // 1. Rebind listeners on newly inserted button/input inside preserved <dnd5e-inventory>
  const actionsTriggered = [];
  const changeTriggered = [];
  const makeCtrl = (action) => {
    const listeners = {};
    return {
      dataset: action ? { action } : {},
      ariaDisabled: "false",
      addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
      dispatch(ev, payload) { for (const fn of listeners[ev] || []) fn(payload); }
    };
  };
  const newBtn = makeCtrl("edit");
  const newNum = makeCtrl(null);
  const fakeInv = {
    canUse: true,
    _onAction(el, act) { actionsTriggered.push([el, act]); },
    _onChangeInput(ev) { changeTriggered.push(ev); },
    querySelectorAll(sel) {
      if (sel === ".item-action[data-action]") return [newBtn];
      if (sel === 'input[type="number"]') return [newNum];
      return [];
    }
  };
  const fakeRoot = { querySelectorAll: (sel) => (sel === "dnd5e-inventory" ? [fakeInv] : []) };
  const bound = rebindMorphedInventoryListeners(fakeRoot);
  assert.equal(bound, 2);
  newBtn.dispatch("click", { currentTarget: newBtn });
  newNum.dispatch("change", { target: newNum });
  assert.deepEqual(actionsTriggered, [[newBtn, "edit"]]);
  assert.equal(changeTriggered.length, 1);
  // Idempotent on second call (WeakSet prevents duplicate handlers)
  assert.equal(rebindMorphedInventoryListeners(fakeRoot), 0);

  // 2. Gridventory active -> inventory is NOT deferred on first render
  const prevGame = globalThis.game;
  try {
    globalThis.game = { modules: new Map([["gridventory", { active: true }]]) };
    const ctrl = createLazyHiddenTabsController({ isEnabled: () => true });
    class FakeSheet {
      static TABS = [{ tab: "details" }, { tab: "inventory" }, { tab: "spells" }, { tab: "effects" }];
      static PARTS = {
        details: { template: "a" },
        inventory: { template: "b" },
        spells: { template: "c" },
        effects: { template: "d" }
      };
      constructor() {
        this.tabGroups = { primary: "details" };
        this.rendered = true;
        this.actor = {
          limited: false,
          system: { attributes: { hp: { value: 20 } } },
          effects: [{ disabled: false, system: { conditions: [{ k: "bloodied" }] } }]
        };
        this.element = {
          classList: { contains: () => false },
          querySelector: (sel) => {
            const m = sel.match(/data-application-part="([^"]+)"/);
            if (!m) return null;
            return {
              classList: { contains: (c) => c === "tab" || (c === "active" && m[1] === "effects") },
              querySelectorAll: () => []
            };
          }
        };
      }
    }
    const sh = new FakeSheet();
    const deferred = ctrl.prepareFirstRenderDeferredParts(sh, { isFirstRender: true, parts: ["details", "inventory", "spells", "effects"] }, false);
    assert.deepEqual(deferred, ["spells", "effects"], "inventory must not be deferred when Gridventory is active");

    // 3. Active effects tab must NOT be skipped on hpOnly update when actor has plural system.conditions effects
    sh.tabGroups.primary = "effects";
    const opts = {
      isFirstRender: false,
      renderContext: "updateActor",
      renderData: { system: { attributes: { hp: { value: 18 } } } },
      parts: ["effects", "spells"]
    };
    ctrl.filterRenderParts(sh, opts, false);
    assert.equal(opts.parts.includes("effects"), true, "effects tab must re-render when conditional effects exist");
    assert.equal(opts.parts.includes("spells"), false, "spells tab still skipped on hpOnly update");
  } finally {
    globalThis.game = prevGame;
  }
});

test("perf-gpu O1: empty bg lighting, coloration, and weather pass bypasses respect VisionMode uniforms", async () => {
  const {
    canBypassEmptyBgLighting,
    canBypassEmptyColoration,
    canBypassEmptyWeather
  } = await import("../scripts/perf-gpu.mjs");

  const bgF = { enabled: true, uniforms: { contrast: 0 } };
  assert.equal(canBypassEmptyBgLighting({ visible: true, renderable: true, children: [], filters: [bgF], filter: bgF }), true);
  assert.equal(canBypassEmptyBgLighting({ visible: true, renderable: true, children: [], filters: [{ enabled: true, uniforms: { contrast: 0.25 } }] }), false);

  const colBg = { zIndex: -Infinity, visible: true, renderable: true, alpha: 1 };
  const colF = { enabled: true, uniforms: { contrast: 0, replacementColor: [0, 0, 0] } };
  assert.equal(canBypassEmptyColoration({ visible: true, renderable: true, children: [colBg], filters: [colF], filter: colF }), true);
  // Non-black replacementColor (custom VisionMode) MUST NOT bypass coloration pass
  const colFVision = { enabled: true, uniforms: { contrast: 0, replacementColor: [0.2, 0, 0] } };
  assert.equal(canBypassEmptyColoration({ visible: true, renderable: true, children: [colBg], filters: [colFVision], filter: colFVision }), false);

  assert.equal(canBypassEmptyWeather({ visible: true, renderable: true, effects: new Map(), weatherEffects: { children: [] }, children: [], filters: [{ enabled: false }] }), true);
  assert.equal(canBypassEmptyWeather({ visible: true, renderable: true, effects: new Map([["rain", {}]]), weatherEffects: { children: [] }, children: [], filters: [] }), false);
});

test("ChunkedFogManager P6/M-O1: isPointExplored uses cached alpha and 3x3 neighborhood", async () => {
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");
  const prevCanvas = globalThis.canvas;
  try {
    const fog = new ChunkedFogManager();
    fog.enabled = true;
    globalThis.canvas = { scene: { tokenVision: true, fog: { mode: 1 } } };

    // 256x256 chunk with a single explored pixel at (10, 10)
    const buf = new Uint8ClampedArray(256 * 256 * 4);
    buf[(10 * 256 + 10) * 4 + 3] = 255;
    let getImgCalls = 0;
    fog.chunks.set("0_0", {
      ctx: {
        getImageData(x, y, w, h) {
          getImgCalls++;
          assert.equal(w, 256);
          assert.equal(h, 256);
          return { data: buf };
        }
      },
      texture: { baseTexture: { update() {} } }
    });

    // Pixel (11, 11) is 1px diagonal neighbor of (10, 10) -> must be explored under vanilla 3x3 check
    const pxToWorld = 4096 / 256;
    assert.equal(fog.isPointExplored({ x: 11 * pxToWorld + 1, y: 11 * pxToWorld + 1 }), true);
    assert.equal(fog.isPointExplored({ x: 20 * pxToWorld + 1, y: 20 * pxToWorld + 1 }), false);
    assert.equal(getImgCalls, 1, "subsequent isPointExplored calls must hit CPU alpha cache");
  } finally {
    globalThis.canvas = prevCanvas;
  }
});

test("pre-release fixes: H3 weather leaf sprite, H4 cancelled preUpdate scene reset, H6 v14 occlusion.modes, H9 SharedVideoTokenPool race, M5/M2 codec flags/effects", async () => {
  const { canBypassEmptyWeather, acquireSharedVideoTexture, pruneSharedVideoPool } = await import("../scripts/perf-gpu.mjs");
  const { patchSceneScopedReset } = await import("../scripts/perf-cpu.mjs");
  const { resolveLightItem, resolveSoundItem, resolveTileItem, virtualSoundToDocData } = await import("../scripts/spatial-codec.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  // H3: leaf PIXI.Sprite directly under canvas.weather (children: []) must NOT be bypassed
  const leafSprite = { visible: true, renderable: true, destroyed: false, isSprite: true, children: [] };
  assert.equal(
    canBypassEmptyWeather({
      visible: true,
      renderable: true,
      effects: new Map(),
      weatherEffects: { children: [] },
      suppression: { children: [] },
      children: [leafSprite],
      filters: []
    }),
    false,
    "leaf Sprite on canvas.weather must prevent weather pass bypass"
  );

  // H9: in-flight createCopy finishing AFTER pruneSharedVideoPool(true) must immediately destroy leaked video/BaseTexture
  let resolveCopy;
  let copyTexDestroyed = 0;
  let videoPaused = false;
  const fakeVideo = { pause() { videoPaused = true; }, src: "blob:x", load() {} };
  const fakeSource = { duration: 4, getAttribute: () => "tok.webm" };
  let copyCount = 0;
  const createCopy = () => {
    copyCount++;
    if (copyCount === 1) {
      return new Promise((r) => {
        resolveCopy = () => r({
          baseTexture: { destroyed: false, resource: { source: fakeVideo }, destroy() { copyTexDestroyed++; } },
          destroy(full) { if (full) copyTexDestroyed++; }
        });
      });
    }
    return Promise.resolve({ baseTexture: { destroyed: false, fresh: true } });
  };
  const p = acquireSharedVideoTexture(fakeSource, { destroyed: false, document: { getFlag: () => true } }, createCopy);
  pruneSharedVideoPool(true);
  resolveCopy();
  const resTex = await p;
  assert.equal(videoPaused, true, "stale in-flight video must be paused and cleared");
  assert.equal(copyTexDestroyed, 1, "stale in-flight BaseTexture must be destroyed immediately");
  assert.equal(resTex.baseTexture.fresh, true, "caller falls back cleanly after pool teardown");
  pruneSharedVideoPool(true);

  // M2/M5: removing third-party flags or sound effects in edits must NOT resurrect manifest values
  const rawLight = [100, 100, 20, 10, "#fff", 0.5, "", 0, { gid: "g1", flags: { modA: { k: 1 } } }];
  const resLight = resolveLightItem("0_0", 0, rawLight, { "0_0:l:0": { x: 100, y: 100, dim: 20, bright: 10 } }, 0);
  assert.equal(resLight.gid, "g1", "gid must be preserved from manifest");
  assert.equal(resLight.flags, undefined, "deleted third-party flags must not resurrect from manifest");

  const rawSound = [100, 100, 20, "a.ogg", 0.5, true, true, 0, 1, 0, { gid: "sg1", effects: { base: { type: "reverb", intensity: 5 } }, flags: { modA: { a: 1 } } }];
  const resSound = resolveSoundItem("0_0", 0, rawSound, { "0_0:s:0": { x: 100, y: 100, radius: 20, path: "a.ogg" } }, 0);
  assert.equal(resSound.gid, "sg1");
  assert.equal(resSound.effects, undefined, "deleted audio effects must not resurrect from manifest");
  assert.equal(resSound.flags, undefined, "deleted sound flags must not resurrect from manifest");
  const sndDoc = virtualSoundToDocData(resSound, "lvl1", { includeDefaults: true });
  assert.equal(sndDoc.effects?.base?.type, null, "includeDefaults must explicitly clear sound effects");

  const rawTile = { src: "t.webp", x: 0, y: 0, w: 100, h: 100, gid: "tg1", flags: { modA: { x: 1 } } };
  const resTile = resolveTileItem(0, rawTile, { "t:0": { src: "t.webp", x: 10, y: 0, w: 100, h: 100 } }, 0);
  assert.equal(resTile.gid, "tg1");
  assert.equal(resTile.flags, undefined, "deleted tile flags must not resurrect from manifest");

  // Round 2 Part B #6: resolveWallItem must not resurrect deleted third-party flags
  const { resolveWallItem } = await import("../scripts/spatial-codec.mjs");
  const rawWall = [0, 0, 100, 0, 20, 20, 20, 20, 0, { gid: "wg1", flags: { wallMod: { k: 1 } } }];
  const resWall = resolveWallItem("0_0", "w", 0, rawWall, { "0_0:w:0": { c: [0, 0, 120, 0], move: 20, sight: 20, light: 20, sound: 20 } }, null, "lvl1");
  assert.equal(resWall.gid, "wg1");
  assert.equal(resWall.flags, undefined, "resolveWallItem must not resurrect deleted flags from manifest");

  // H4: cancelled preUpdate (no onUpdate) followed by updateSource/microtask must NOT skip full scene.reset()
  const prevConfig = globalThis.CONFIG;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    let fullResets = 0;
    class FakeScene {
      constructor() {
        this.dimensions = { width: 1000, height: 1000 };
        this.tokens = new Map([["t1", { id: "t1", reset() {} }]]);
      }
      _dispatchDescendantDocumentEvents() {}
      updateSource() {}
      reset() { fullResets++; }
    }
    globalThis.CONFIG = { Scene: { documentClass: FakeScene } };
    assert.equal(patchSceneScopedReset(), true);
    const sc = new FakeScene();
    sc._dispatchDescendantDocumentEvents("preUpdate", "tokens", [[{ _id: "t1", x: 5 }]], sc);
    // Simulate direct scene.update() after cancelled preUpdateToken hook
    sc.updateSource({ darkness: 0.5 });
    sc.reset();
    assert.equal(fullResets, 1, "updateSource must clear stale scoped pending reset so full scene.reset() runs");
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }

  // Round 2 Part A #2: destroyed token awaiting torn-down shared video pool must abort without calling createCopy()
  let resolveSlow;
  let leakedCopies = 0;
  const slowSource = { duration: 4, getAttribute: () => "torn.webm" };
  const destroyedTok = { destroyed: false, document: { getFlag: () => true } };
  const slowCreate = () => {
    leakedCopies++;
    if (leakedCopies === 1) {
      return new Promise((r) => {
        resolveSlow = () => r({
          baseTexture: { destroyed: false, resource: { source: { pause() {}, load() {} } }, destroy() {} },
          destroy() {}
        });
      });
    }
    return Promise.resolve({ baseTexture: { destroyed: false } });
  };
  const pDestroyed = acquireSharedVideoTexture(slowSource, destroyedTok, slowCreate);
  destroyedTok.destroyed = true;
  pruneSharedVideoPool(true);
  resolveSlow();
  await assert.rejects(pDestroyed, /Symbol\(blDestroyedVideoToken\)|.*/, "destroyed token must abort instead of leaking createCopy()");
  assert.equal(leakedCopies, 1, "destroyed token must NOT invoke fallback createCopy() after pool teardown");
  pruneSharedVideoPool(true);
});

test("Round 2 Part A #1: patchActorFastResourceReset preserves attunement.value and spellcasting.preparation.value", async () => {
  const { patchActorFastResourceReset } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevGame = globalThis.game;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    let fullFinalCalls = 0;
    class FakeEmbeddedCollection extends Array {
      constructor(model, items) {
        super(...items);
        this.name = "items";
        this.model = model;
        this._initialized = true;
        this._source = items;
      }
      get size() { return this.length; }
      initialize() {}
    }
    class FakeItem {
      constructor(actor, id, type, system) {
        this.parent = actor;
        this.id = id;
        this.type = type;
        this.system = system;
        this.effects = { size: 0 };
      }
      _safePrepareData() {}
      prepareFinalAttributes() { fullFinalCalls++; }
    }
    class FakeActor {
      constructor() {
        this.system = { attributes: { hp: { value: 30, max: 30 }, attunement: { value: 0, max: 3 } } };
        this.effects = [];
        this.identifiedItems = new Map();
        const wizardClass = {
          system: { spellcasting: { preparation: { value: 0, max: 5 } } },
          subclass: { system: { spellcasting: { preparation: { value: 0, max: 2 } } } }
        };
        this.spellcastingClasses = { wizard: wizardClass };
        const itemsList = [
          new FakeItem(this, "i1", "equipment", { attuned: true }),
          new FakeItem(this, "i2", "weapon", { attuned: true }),
          new FakeItem(this, "i3", "spell", { classIdentifier: "wizard", countsPrepared: true }),
          new FakeItem(this, "i4", "spell", { classIdentifier: "wizard", countsPrepared: true }),
          new FakeItem(this, "i5", "spell", { classIdentifier: "wizard", countsPrepared: false }),
          new FakeItem(this, "i6", "consumable", {}),
          new FakeItem(this, "i7", "loot", {}),
          new FakeItem(this, "i8", "tool", {})
        ];
        this.items = new FakeEmbeddedCollection(this, itemsList);
      }
      updateSource() {}
      prepareData() {}
      prepareEmbeddedDocuments() {}
      reset() {
        this.system.attributes.attunement.value = 0;
        this.spellcastingClasses.wizard.system.spellcasting.preparation.value = 0;
        this.spellcastingClasses.wizard.subclass.system.spellcasting.preparation.value = 0;
        this.items.initialize();
        this.prepareEmbeddedDocuments();
        for (const it of this.items) {
          it._safePrepareData();
          it.prepareFinalAttributes();
        }
      }
    }
    globalThis.game = { system: { id: "dnd5e" } };
    globalThis.foundry = { abstract: { EmbeddedCollection: FakeEmbeddedCollection } };
    globalThis.CONFIG = { Actor: { documentClass: FakeActor }, Item: { documentClass: FakeItem } };
    assert.equal(patchActorFastResourceReset(), true);

    const actor = new FakeActor();
    actor.updateSource({ system: { attributes: { hp: { value: 25 } } } });
    actor.reset();

    assert.equal(fullFinalCalls, 0, "skippable items must take fast path");
    assert.equal(actor.system.attributes.attunement.value, 2, "attunement.value must be preserved on fast resource reset");
    assert.equal(actor.spellcastingClasses.wizard.system.spellcasting.preparation.value, 2, "class spell preparation.value must be preserved");
    assert.equal(actor.spellcastingClasses.wizard.subclass.system.spellcasting.preparation.value, 2, "subclass spell preparation.value must be preserved");

    // Round 3 Part A #6: if item._initialize() was skipped in updateSource and eligibility later breaks before prepareData,
    // activateFastResourcePass must re-run actor.items.initialize() so non-idempotent armor.value += bonus never doubles.
    let armorValue = 19; // already prepared (base 18 + 1 magicalBonus)
    let armorResetCalls = 0;
    const actor2 = new FakeActor();
    actor2.items[0]._initialize = () => { armorResetCalls++; armorValue = 18; };
    actor2.items[0].prepareFinalAttributes = () => { armorValue += 1; };
    // Simulate Foundry DataModel#_updateCommit calling items.initialize() during updateSource
    const wrappedUpd = FakeActor.prototype.updateSource;
    const origReset = FakeActor.prototype.reset;
    FakeEmbeddedCollection.prototype.initialize = function (opts) {
      for (const doc of this) doc._initialize?.(opts);
    };
    _resetWrapperRegistryForTests();
    class FakeCommitActor extends FakeActor {
      updateSource() {
        this.items.initialize();
      }
      prepareData() {
        for (const it of this.items) it.prepareFinalAttributes();
      }
    }
    globalThis.CONFIG = { Actor: { documentClass: FakeCommitActor }, Item: { documentClass: FakeItem } };
    assert.equal(patchActorFastResourceReset(), true);
    const commitActor = new FakeCommitActor();
    commitActor.items[0]._initialize = () => { armorResetCalls++; armorValue = 18; };
    commitActor.items[0].prepareFinalAttributes = () => { armorValue += 1; };
    commitActor.updateSource({ system: { attributes: { hp: { value: 20 } } } });
    assert.equal(armorResetCalls, 0, "skippable item._initialize must be skipped during fast updateSource");
    // Break eligibility before prepareData (e.g. perfEnabled toggled off mid-update)
    PERF_CONFIG.perfEnabled = false;
    commitActor.prepareData();
    assert.equal(armorResetCalls, 1, "fallback full prepareData must re-initialize skipped items first");
    assert.equal(armorValue, 19, "non-idempotent armor.value += bonus must NOT double-apply (must stay 19, not 20)");

    // Round 4 Part A #2: nested updateSource -> items.initialize -> prepareData must NOT double-initialize non-skippable class items,
    // and a no-op updateSource returning {} must clear _pendingFastResourceActorReset immediately.
    PERF_CONFIG.perfEnabled = true;
    _resetWrapperRegistryForTests();
    let classInitCalls = 0;
    let nestedPrepFinalCalls = 0;
    class FakeLinkedActor extends FakeActor {
      constructor() {
        super();
        const clsItem = new FakeItem(this, "cls1", "class", {});
        clsItem._initialize = () => { classInitCalls++; };
        this.items.push(clsItem);
        this.items._source = this.items;
      }
      updateSource(ch) {
        if (ch?.system?.attributes?.hp?.value === 30) return {}; // no-op diff
        this.items.initialize();
        this.prepareData();
        return ch;
      }
      prepareData() {
        for (const it of this.items) {
          it._safePrepareData();
          it.prepareFinalAttributes();
        }
      }
      reset() {
        for (const it of this.items) {
          it._safePrepareData();
          if (it.id === "i1") nestedPrepFinalCalls++;
          it.prepareFinalAttributes();
        }
      }
    }
    globalThis.CONFIG = { Actor: { documentClass: FakeLinkedActor }, Item: { documentClass: FakeItem } };
    assert.equal(patchActorFastResourceReset(), true);
    const linked = new FakeLinkedActor();
    linked.updateSource({ system: { attributes: { hp: { value: 24 } } } });
    assert.equal(classInitCalls, 1, "linked Actor updateSource must initialize non-skippable class exactly ONCE (no double-init)");
    // No-op updateSource (empty diff) must NOT leave stale pending fast reset for a subsequent actor.reset()
    let nonResourceItemPrep = 0;
    linked.items[0]._safePrepareData = () => { nonResourceItemPrep++; };
    linked.updateSource({ system: { attributes: { hp: { value: 30 } } } });
    linked.reset();
    assert.equal(nonResourceItemPrep, 1, "no-op updateSource must clear pending fast reset so subsequent reset() runs full item prep");

    // Round 5 Part A #2: validation throw inside updateSource must also clear pending fast reset immediately
    let throwPrepRuns = 0;
    _resetWrapperRegistryForTests();
    class FakeThrowActor extends FakeLinkedActor {
      updateSource() { throw new Error("DataModelValidationError"); }
    }
    globalThis.CONFIG = { Actor: { documentClass: FakeThrowActor }, Item: { documentClass: FakeItem } };
    assert.equal(patchActorFastResourceReset(), true);
    const badActor = new FakeThrowActor();
    badActor.items[0]._safePrepareData = () => { throwPrepRuns++; };
    assert.throws(() => badActor.updateSource({ system: { currency: { gp: -5 } } }), /DataModelValidationError/);
    badActor.reset();
    assert.equal(throwPrepRuns, 1, "validation throw in updateSource must clear pending fast reset so subsequent reset() runs full item prep");
    // Round 6 Part A #2: non-recursive updateSource (`{ recursive: false }`) must NOT take the fast-resource path
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = { Actor: { documentClass: FakeLinkedActor }, Item: { documentClass: FakeItem } };
    assert.equal(patchActorFastResourceReset(), true);
    const nonRecActor = new FakeLinkedActor();
    let nonRecPrepRuns = 0;
    nonRecActor.items[0]._safePrepareData = () => { nonRecPrepRuns++; };
    nonRecActor.updateSource({ system: { attributes: { hp: { value: 22 } } } }, { recursive: false });
    assert.equal(nonRecPrepRuns, 1, "updateSource({ recursive: false }) must run full item preparation");

    // Round 7 Part A #1: Foundry v14 ForcedReplacement Proxy must NOT pass isPlainObj / isSafeResourceOnlyActorChanges
    const { isSafeResourceOnlyActorChanges } = await import("../scripts/perf-cpu.mjs");
    class FakeDataFieldOperator { constructor(v) { this.value = v; } }
    class FakeForcedReplacement extends FakeDataFieldOperator {}
    const inner = { attributes: { hp: { value: 22 } } };
    const frProxy = new Proxy(new FakeForcedReplacement(inner), {
      get: (_t, p) => inner[p],
      ownKeys: () => Reflect.ownKeys(inner),
      getOwnPropertyDescriptor: (_t, p) => Object.getOwnPropertyDescriptor(inner, p)
    });
    assert.equal(isSafeResourceOnlyActorChanges(nonRecActor, { system: frProxy }), false, "ForcedReplacement Proxy must be rejected by isSafeResourceOnlyActorChanges");
    assert.ok(wrappedUpd && origReset && nestedPrepFinalCalls === 2);
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.game = prevGame;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("Round 3 fixes: dnd5e v6 Filter private #definition detection, TextureLoader local cache-bust fallback, ChunkedFog hidden/uncontrolled shared FoW", async () => {
  const { isSafeNoItemImpactEffectData } = await import("../scripts/perf-cpu.mjs");
  const { createLazyHiddenTabsController } = await import("../scripts/perf-sheets.mjs");
  const { patchTextureLoaderConcurrency, _resetTextureLoaderPatchForTests } = await import("../scripts/perf-auto.mjs");
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  // 1. dnd5e v6 Filter uses private #definition so Object.keys(filter) === []
  class FakeDnd5eFilter {
    #definition;
    constructor(def) { this.#definition = def; }
    some(cb) {
      const def = this.#definition;
      if (!def || typeof def !== "object") return false;
      if (Array.isArray(def.v)) return def.v.some((child) => cb(child));
      return Boolean(cb(def));
    }
  }
  const emptyFilter = new FakeDnd5eFilter({});
  const hpFilter = new FakeDnd5eFilter({ k: "attributes.hp.value", o: "lt", v: 20 });
  assert.deepEqual(Object.keys(hpFilter), [], "sanity: private-field Filter has empty Object.keys");
  assert.equal(isSafeNoItemImpactEffectData({ type: "base", statuses: ["prone"], changes: [], system: { conditions: emptyFilter } }), true);
  assert.equal(isSafeNoItemImpactEffectData({ type: "base", statuses: ["prone"], changes: [], system: { conditions: hpFilter } }), false);

  // perf-sheets filterRenderParts must NOT skip effects tab when actor has an active Filter condition
  const ctrl = createLazyHiddenTabsController({ isEnabled: () => true });
  const makeTab = (id, active = false) => ({
    dataset: { applicationPart: id, tab: id },
    classList: { contains: (c) => c === "tab" || (active && c === "active") },
    querySelectorAll: () => []
  });
  const tabs = { details: makeTab("details", true), effects: makeTab("effects", false) };
  const makeTestSheet = (filterInst) => ({
    rendered: true,
    render() { return Promise.resolve(); },
    constructor: {
      TABS: [{ tab: "details" }, { tab: "effects" }],
      PARTS: { details: {}, effects: {} }
    },
    tabGroups: { primary: "details" },
    element: { querySelector: (sel) => tabs[/="([^"]+)"/.exec(sel)?.[1]] ?? null },
    actor: {
      system: { attributes: { hp: { value: 25, max: 30 } } },
      allApplicableEffects: () => [{ disabled: false, system: { conditions: filterInst } }]
    }
  });
  const sheetCond = makeTestSheet(hpFilter);
  const optsCond = { parts: ["details", "effects"], renderContext: "updateActor", renderData: { system: { attributes: { hp: { value: 25 } } } } };
  ctrl.filterRenderParts(sheetCond, optsCond, false);
  assert.equal(ctrl.onTabChanged(sheetCond, "effects", "primary"), true, "effects tab with dnd5e Filter condition must be marked dirty on HP update");

  const sheetEmpty = makeTestSheet(emptyFilter);
  const optsEmpty = { parts: ["details", "effects"], renderContext: "updateActor", renderData: { system: { attributes: { hp: { value: 25 } } } } };
  ctrl.filterRenderParts(sheetEmpty, optsEmpty, false);
  assert.equal(ctrl.onTabChanged(sheetEmpty, "effects", "primary"), false, "effects tab with empty Filter({}) stays clean on HP update");

  // 2. TextureLoader stall recovery must fall back to ?bl= when foundry.utils.getCacheBustURL returns false for local URLs
  const prevFoundry = globalThis.foundry;
  const prevPixi = globalThis.PIXI;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetTextureLoaderPatchForTests();
    PERF_CONFIG.perfEnabled = true;
    const seenUrls = [];
    class FakeTL {
      async load() {}
      async loadTexture(src) {
        seenUrls.push(src);
        if (seenUrls.length === 1) return new Promise(() => {}); // stall first call
        return { baseTexture: { valid: true }, src };
      }
    }
    globalThis.foundry = {
      canvas: { TextureLoader: FakeTL },
      utils: { getCacheBustURL: () => false }
    };
    globalThis.PIXI = {};
    const prevWarn = console.warn;
    console.warn = () => {};
    try {
      assert.equal(patchTextureLoaderConcurrency({ stallTimeoutMs: 20, retryTimeoutMs: 200 }), true);
      const tl = new FakeTL();
      const res = await tl.loadTexture("worlds/test/map.webp");
      assert.equal(seenUrls.length, 2);
      assert.equal(typeof seenUrls[1], "string", "retry URL must be a string, never boolean false");
      assert.match(seenUrls[1], /^worlds\/test\/map\.webp\?bl=\d+$/);
      assert.equal(res.src, seenUrls[1]);
    } finally {
      console.warn = prevWarn;
    }
  } finally {
    _resetTextureLoaderPatchForTests();
    _resetWrapperRegistryForTests();
    globalThis.foundry = prevFoundry;
    globalThis.PIXI = prevPixi;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
  }

  // 3. ChunkedFogManager SHARED mode: hidden controlled player token stays GM-private; uncontrolled player token reveals via _createSharedFogVisionSource
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevConst = globalThis.CONST;
  try {
    globalThis.CONST = { FOG_EXPLORATION_MODES: { DISABLED: 0, INDIVIDUAL: 1, SHARED: 2 } };
    globalThis.game = { user: { id: "gm1", isGM: true } };
    const fog = new ChunkedFogManager();
    fog.enabled = true;
    fog.mode = 2;
    fog.levelId = "lvl1";
    fog.container = {};
    const recorded = { shared: 0, private: 0 };
    fog._applyPolygons = (polys, opts) => { recorded[opts?.target] = (recorded[opts?.target] || 0) + polys.length; };

    let sharedCreated = 0;
    let sharedDestroyed = 0;
    const sharedPoly = { points: [0, 0, 200, 0, 200, 200] };
    const hiddenPoly = { points: [500, 500, 700, 500, 700, 700] };
    const hiddenControlledVs = {
      active: true,
      isBlinded: false,
      isPreview: false,
      sourceId: "Token.hid",
      data: { level: "lvl1", radius: 300 },
      shape: hiddenPoly,
      object: { id: "hid", document: { hidden: true, hasPlayerOwner: true } }
    };
    const uncontrolledPlayerTok = {
      id: "pc1",
      destroyed: false,
      isPreview: false,
      vision: undefined, // GM destroys tok.vision for uncontrolled tokens in Foundry v14
      _visionSourceVersion: 1,
      document: { hidden: false, hasPlayerOwner: true },
      _isFogExplorationSource: () => true,
      _getVisionSourceData: () => ({ level: "lvl1", radius: 300 }),
      _getVisionBlindedStates: () => ({}),
      _createSharedFogVisionSource: () => {
        sharedCreated++;
        return {
          active: false, // Foundry v14 _createSharedFogVisionSource returns an UNATTACHED source (active === false)!
          isBlinded: false,
          isPreview: false,
          sourceId: "Token.pc1",
          data: { level: "lvl1", radius: 300 },
          shape: sharedPoly,
          blinded: {},
          object: { id: "pc1", document: { hidden: false, hasPlayerOwner: true } },
          initialize() {},
          destroy() { sharedDestroyed++; }
        };
      }
    };
    globalThis.canvas = {
      effects: { visionSources: new Set([hiddenControlledVs]), lightSources: new Set(), darknessSources: new Set() },
      tokens: { placeables: [uncontrolledPlayerTok], controlled: [] },
      environment: { globalLightSource: { active: false }, darknessLevel: 0 }
    };

    fog.revealFromActiveVision({ broadcast: false, emitExplored: false });
    assert.equal(sharedCreated, 1, "uncontrolled player token must use _createSharedFogVisionSource");
    assert.equal(recorded.shared, 1, "only visible uncontrolled player token must burn shared fog");
    assert.equal(recorded.private, 1, "hidden controlled player token must stay strictly in GM private fog");

    fog._clearSharedFogVisionSources();
    assert.equal(sharedDestroyed, 1, "cached shared fog vision sources must be destroyed on cleanup");
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.CONST = prevConst;
  }
});

test("Round 4 Part B fixes: syncVisionModeVisibility _onBatchChanged, VirtualLayerEditors macro getters, vision-5e baseActor.statuses", async () => {
  const { MegaLightBatch } = await import("../scripts/light-batch.mjs");
  const { VirtualLayerEditors } = await import("../scripts/layer-editors.mjs");
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");

  // 1. MegaLightBatch.syncVisionModeVisibility invokes _onBatchChanged when mesh visibility flips back on
  const prevCanvas = globalThis.canvas;
  try {
    let batchChangedCalls = 0;
    const lb = new MegaLightBatch();
    lb._onBatchChanged = () => { batchChangedCalls++; };
    lb._monoBatch = {
      visibleIndexCount: 6,
      activeCount: 1,
      illumMesh: { visible: false, destroyed: false },
      colorMesh: { visible: false, destroyed: false }
    };
    globalThis.canvas = { visibility: { visionModeData: { source: { visionMode: { lighting: { illumination: { visibility: 1 }, coloration: { visibility: 1 } } } } } } };
    lb.syncVisionModeVisibility();
    assert.equal(lb._monoBatch.illumMesh.visible, true);
    assert.equal(lb._monoBatch.colorMesh.visible, true);
    assert.equal(batchChangedCalls, 1, "syncVisionModeVisibility must trigger _onBatchChanged to re-enable canvas.effects.coloration.visible");
  } finally {
    globalThis.canvas = prevCanvas;
  }

  // 3. VirtualLayerEditors exposes lightMacroGfx & soundMacroGfx getters
  const vle = new VirtualLayerEditors({});
  const fakeLightGfx = { visible: true };
  const fakeSoundGfx = { visible: true };
  vle._light.macroGfx = fakeLightGfx;
  vle._sound.macroGfx = fakeSoundGfx;
  assert.equal(vle.lightMacroGfx, fakeLightGfx);
  assert.equal(vle.soundMacroGfx, fakeSoundGfx);

  // 4. TokenImpostorLayer._isUnmountedStealthedForVision5e checks baseActor.statuses and actor.statuses
  const prevGame2 = globalThis.game;
  try {
    globalThis.game = { modules: new Map([["vision-5e", { active: true }]]) };
    const imp = new TokenImpostorLayer();
    assert.equal(imp._isUnmountedStealthedForVision5e({ isLazyDelta: true, baseActor: { statuses: new Set(["hidden"]) } }), true);
    assert.equal(imp._isUnmountedStealthedForVision5e({ isLazyDelta: false, actor: { statuses: new Set(["ethereal"]) } }), true);
    assert.equal(imp._isUnmountedStealthedForVision5e({ isLazyDelta: true, baseActor: { statuses: new Set(["prone"]) } }), false);
  } finally {
    globalThis.game = prevGame2;
  }

  // 5. Round 5 Part A #1: BaseActorSheet + VehicleActorSheet _onRender guards prevent duplicate listeners across partial renders
  //    while allowing OBSERVER -> OWNER transition to bind editable listeners without blocking non-blur events.
  const { patchActorSheetLazyHiddenTabs, _resetLazyHiddenTabsForTests } = await import("../scripts/perf-sheets.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");
  const prevDnd5e = globalThis.dnd5e;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevMerge = PERF_CONFIG.perfSheetRenderMerge;
  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetLazyHiddenTabsForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfSheetRenderMerge = true;

    const makeListenEl = () => {
      const counts = { change: 0, blur: 0 };
      const proto = {
        addEventListener(type) { counts[type] = (counts[type] || 0) + 1; }
      };
      return Object.assign(Object.create(proto), { counts });
    };
    const sidebarInput = makeListenEl();
    const vehicleInline = makeListenEl();
    const element = {
      querySelectorAll(sel) {
        if (sel.includes("toggleEditInline")) return [vehicleInline];
        return [sidebarInput, vehicleInline];
      }
    };
    class FakeBaseSheet {
      static TABS = [{ tab: "details" }, { tab: "features" }];
      static PARTS = { sidebar: {}, details: {}, features: {} };
      constructor(editable) {
        this.isEditable = editable;
        this.element = element;
        this.tabGroups = { primary: "details" };
        this.rendered = true;
      }
      _configureRenderOptions() {}
      changeTab() {}
      async _onRender() {
        if (this.isEditable) {
          for (const el of this.element.querySelectorAll(".level-selector")) el.addEventListener("change", () => {});
        }
      }
    }
    class FakeVehSheet extends FakeBaseSheet {
      async _onRender(ctx, opts) {
        await super._onRender(ctx, opts);
        for (const el of this.element.querySelectorAll('[data-action="toggleEditInline"] input[hidden]')) {
          el.addEventListener("blur", () => {});
        }
      }
    }
    globalThis.dnd5e = { applications: { actor: { BaseActorSheet: FakeBaseSheet, VehicleActorSheet: FakeVehSheet } } };
    assert.equal(patchActorSheetLazyHiddenTabs(), true);

    // First render as OBSERVER (isEditable=false): blur binds once, change does NOT bind
    const vs = new FakeVehSheet(false);
    await vs._onRender({}, { parts: ["sidebar", "details"] });
    assert.equal(vehicleInline.counts.blur, 1);
    assert.equal(vehicleInline.counts.change, 0);
    assert.equal(sidebarInput.counts.change, 0);

    // Permission upgrades to OWNER (isEditable=true) + partial tab render: blur stays 1 (no dup), change binds ONCE!
    vs.isEditable = true;
    await vs._onRender({}, { parts: ["features"] });
    assert.equal(vehicleInline.counts.blur, 1, "VehicleActorSheet blur listener must not duplicate on partial render");
    assert.equal(vehicleInline.counts.change, 1, "OBSERVER -> OWNER must still allow BaseActorSheet change listener binding");
    assert.equal(sidebarInput.counts.change, 1);

    // Subsequent partial tab renders must NOT add duplicate change or blur listeners to preserved sidebar/inline elements
    await vs._onRender({}, { parts: ["details"] });
    await vs._onRender({}, { parts: ["features"] });
    assert.equal(sidebarInput.counts.change, 1, "preserved sidebar input must never accumulate duplicate change listeners");
    assert.equal(vehicleInline.counts.change, 1);
    assert.equal(vehicleInline.counts.blur, 1);
  } finally {
    _resetLazyHiddenTabsForTests();
    _resetWrapperRegistryForTests();
    globalThis.dnd5e = prevDnd5e;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfSheetRenderMerge = prevMerge;
  }
});

test("boundless-selection computeSmartSelectAllPlan honors stage-2 repeat even after stage-1 vision narrows visible count below threshold", async () => {
  const { computeSmartSelectAllPlan } = await import("../scripts/boundless-selection.mjs");

  const stage1 = computeSmartSelectAllPlan({
    isBoundless: false,
    totalOnLevel: 136,
    inViewCount: 23,
    lastState: null,
    nowMs: 1000,
    layerName: "tokens",
    levelId: "scene1:lvl1"
  });
  assert.equal(stage1.action, "viewport");
  assert.ok(stage1.nextState);
  stage1.nextState.gmUnfiltered = true;

  // After stage 1 selects a sight-enabled token, visible count drops to 29 (<= 80 threshold);
  // pressing Ctrl+A again within 2.5s must STILL expand to the full level!
  const stage2 = computeSmartSelectAllPlan({
    isBoundless: false,
    totalOnLevel: 29,
    inViewCount: 23,
    lastState: stage1.nextState,
    nowMs: 1500,
    layerName: "tokens",
    levelId: "scene1:lvl1"
  });
  assert.equal(stage2.action, "level");
  assert.equal(stage2.gmUnfiltered, true);
  assert.equal(stage2.nextState, null);
});

test("perf-cpu patchSceneScopedReset scopes unrelated token create/delete even when scene has attached Regions, but falls back when attached token is deleted", async () => {
  const { patchSceneScopedReset } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevConfig = globalThis.CONFIG;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    let fullResetCalls = 0;
    class FakeScene {
      constructor() {
        this.dimensions = { width: 4000, height: 4000 };
        this._availableLevels = ["l1"];
        this.tokens = new Map([["tokAttached", { id: "tokAttached" }]]);
        this.regions = new Set([{ _source: { attachment: { token: "tokAttached" } }, attachment: { token: "tokAttached" } }]);
      }
      _dispatchDescendantDocumentEvents() {}
      updateSource() {}
      reset() { fullResetCalls++; }
    }
    globalThis.CONFIG = { Scene: { documentClass: FakeScene } };
    assert.equal(patchSceneScopedReset(), true);

    const sc = new FakeScene();

    // 1. Creating unrelated tokens on a scene with a Fire Aura Region must stay scoped (0 full resets)
    sc._dispatchDescendantDocumentEvents("preCreate", "tokens", [[{ _id: "newTok1" }, { _id: "newTok2" }]], sc);
    sc.reset();
    sc._dispatchDescendantDocumentEvents("onCreate", "tokens", [[], []], sc);
    assert.equal(fullResetCalls, 0, "unrelated token create must use scoped reset even with attached Regions on scene");
    assert.equal(sc._availableLevels, null);

    // 2. Deleting unrelated token also stays scoped
    sc._dispatchDescendantDocumentEvents("preDelete", "tokens", [["newTok1"]], sc);
    sc.reset();
    sc._dispatchDescendantDocumentEvents("onDelete", "tokens", [[], ["newTok1"]], sc);
    assert.equal(fullResetCalls, 0, "unrelated token delete must use scoped reset");

    // 3. Deleting the token that HAS an attached Region must fall back to vanilla Scene#reset()
    sc._dispatchDescendantDocumentEvents("preDelete", "tokens", [["tokAttached"]], sc);
    sc.reset();
    sc._dispatchDescendantDocumentEvents("onDelete", "tokens", [[], ["tokAttached"]], sc);
    assert.equal(fullResetCalls, 1, "deleting token referenced by Region.attachment.token must fall back to vanilla Scene#reset()");
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-cpu flushAllDeferredTokenVisibilitySync synchronously refreshes deferred offscreen tokens before selection queries", async () => {
  const { pruneUnchangedTokenVisibility, flushAllDeferredTokenVisibilitySync } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");

  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    globalThis.game = { user: { isGM: true }, settings: { get: () => false } };

    let refreshedCount = 0;
    const tokens = Array.from({ length: 26 }, (_, i) => {
      const rf = new Set(["refreshVisibility"]);
      rf.set = (obj) => { for (const k of Object.keys(obj)) if (obj[k]) rf.add(k); };
      return {
        id: `t${i}`,
        x: i < 2 ? 200 : 5000 + i * 100,
        y: i < 2 ? 200 : 5000,
        w: 100,
        h: 100,
        bounds: { x: i < 2 ? 200 : 5000, y: i < 2 ? 200 : 5000, width: 100, height: 100 },
        visible: false,
        renderable: true,
        controlled: false,
        hover: false,
        isPreview: false,
        destroyed: false,
        mesh: { visible: false, destroyed: false },
        renderFlags: rf,
        _refreshVisibility() {
          this.visible = true;
          this.mesh.visible = true;
          refreshedCount++;
        }
      };
    });

    globalThis.canvas = {
      ready: true,
      stage: { pivot: { x: 250, y: 250 }, scale: { x: 1 }, worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } },
      app: { renderer: { screen: { x: 0, y: 0, width: 800, height: 600 } } },
      screenDimensions: [800, 600],
      visibility: { tokenVision: false },
      effects: { visionSources: [] },
      notes: { placeables: [], active: false, objects: { visible: false } },
      tokens: { placeables: tokens }
    };

    pruneUnchangedTokenVisibility();
    // Far offscreen tokens were deferred, so their visible flag is still stale (false)
    assert.equal(tokens[10].visible, false);

    const flushed = flushAllDeferredTokenVisibilitySync();
    assert.ok(flushed >= 20, `expected >= 20 deferred offscreen tokens flushed, got ${flushed}`);
    assert.equal(tokens[10].visible, true, "sync flush must update t.visible immediately");
    assert.equal(tokens[25].visible, true);
    assert.ok(refreshedCount >= 20);
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("perf-cpu patchDragCloneSyntheticActorReuse skips ActorDelta.apply during Token#_initializeDragLeft and preserves Copy-on-Write", async () => {
  const { patchDragCloneSyntheticActorReuse } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    let applyCalls = 0;
    class FakeActorDelta {
      constructor(parent) {
        this.parent = parent;
        this._createSyntheticActor();
      }
      apply() {
        applyCalls++;
        return { id: "syn_" + applyCalls, hp: 100 };
      }
      _createSyntheticActor() {
        Object.defineProperty(this, "syntheticActor", { value: this.apply(), configurable: true });
      }
      updateSource(changes) {
        if (changes?.hp !== undefined && this.syntheticActor) this.syntheticActor.hp = changes.hp;
        return changes;
      }
      updateSyntheticActor() {
        this.syntheticActor = this.apply();
      }
    }

    class FakeTokenDoc {
      constructor(id, { actorLink = false } = {}) {
        this.id = id;
        this.actorLink = actorLink;
        this._source = { delta: {} };
        this.delta = new FakeActorDelta(this);
      }
      get isLazyDelta() { return false; }
      get actor() { return this.delta?.syntheticActor ?? null; }
      clone(data = {}, context = {}) {
        const c = new FakeTokenDoc(this.id, { actorLink: this.actorLink });
        return c;
      }
    }

    class FakeToken {
      constructor(doc) { this.document = doc; }
      _initializeDragLeft() {
        this._previewDoc = this.document.clone({}, { keepId: true });
      }
    }

    globalThis.CONFIG = {
      Token: { objectClass: FakeToken, documentClass: FakeTokenDoc },
      ActorDelta: { documentClass: FakeActorDelta }
    };
    globalThis.foundry = {
      canvas: { placeables: { Token: FakeToken } },
      documents: { TokenDocument: FakeTokenDoc, ActorDelta: FakeActorDelta }
    };
    assert.equal(patchDragCloneSyntheticActorReuse(), true);

    const origDoc = new FakeTokenDoc("tok1");
    const origSyn = origDoc.actor;
    assert.equal(applyCalls, 1);

    // 1. Inside Token#_initializeDragLeft: clone reuses origSyn via proxy WITHOUT calling apply()!
    const tok = new FakeToken(origDoc);
    tok._initializeDragLeft();
    assert.equal(applyCalls, 1, "drag preview clone must NOT call ActorDelta.apply()");
    assert.equal(tok._previewDoc.actor.id, origSyn.id, "drag preview clone exposes same syntheticActor data");
    assert.equal(tok._previewDoc.actor.hp, origSyn.hp);
    assert.equal(tok._previewDoc.actor.token, tok._previewDoc, "drag preview actor.token points to previewDoc");
    assert.equal(tok._previewDoc.actor.parent, tok._previewDoc.delta, "drag preview actor.parent points to preview delta");
    assert.equal(tok._previewDoc.actor.isToken, true, "drag preview actor.isToken is true");

    // 2. Copy-on-Write: mutating clone.delta materializes an isolated syntheticActor without touching origSyn!
    tok._previewDoc.delta.updateSource({ hp: 42 });
    assert.equal(applyCalls, 2, "mutating cloned delta must materialize isolated syntheticActor");
    assert.notEqual(tok._previewDoc.actor, origSyn);
    assert.equal(tok._previewDoc.actor.hp, 42);
    assert.equal(origSyn.hp, 100, "original syntheticActor must remain untouched");

    // 3. Outside drag (e.g. TokenConfig / API clone with data): still calls vanilla apply()!
    const apiClone = origDoc.clone({ x: 500 });
    assert.equal(applyCalls, 3, "non-drag clone must still call vanilla ActorDelta.apply()");
    assert.notEqual(apiClone.actor, origSyn);
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("TextureLoader activity-aware stall watchdog avoids false retries during active batch progress, races primary vs retry, and honors hard cap", async () => {
  const { patchTextureLoaderConcurrency, _resetTextureLoaderPatchForTests } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevPixi = globalThis.PIXI;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevWarn = console.warn;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetTextureLoaderPatchForTests();
    PERF_CONFIG.perfEnabled = true;

    const seenUrls = [];
    const promiseCache = {};
    let resolveLatePrimary = null;

    class FakeTL {
      async load() {}
      async loadTexture(src) {
        seenUrls.push(src);
        if (src === "maps/large_bg.webp") {
          // Finishes in 55ms (> 30ms stallTimeoutMs, < 120ms hard cap) while sibling assets make progress
          return new Promise((resolve) => setTimeout(() => resolve({ src, valid: true }), 55));
        }
        if (src.startsWith("maps/sibling_")) {
          return new Promise((resolve) => setTimeout(() => resolve({ src, valid: true }), 5));
        }
        if (src === "maps/late_primary.webp") {
          return new Promise((resolve) => { resolveLatePrimary = resolve; });
        }
        if (src.startsWith("maps/late_primary.webp?")) {
          promiseCache[src] = { promise: new Promise(() => {}) };
          // Retry is slower than late primary: trigger primary resolution right after retry starts
          setTimeout(() => resolveLatePrimary?.({ src: "maps/late_primary.webp", fromPrimary: true }), 10);
          return new Promise(() => {});
        }
        if (src === "maps/hard_hung.webp") {
          return new Promise(() => {});
        }
        if (src.startsWith("maps/hard_hung.webp?")) {
          return { src, recovered: true };
        }
        return { src, valid: true };
      }
    }

    globalThis.foundry = {
      canvas: { TextureLoader: FakeTL },
      utils: { getCacheBustURL: (s) => `${s}?bust=1` }
    };
    globalThis.PIXI = { Assets: { loader: { promiseCache } } };
    const warnings = [];
    console.warn = (...a) => warnings.push(a.join(" "));

    assert.equal(patchTextureLoaderConcurrency({ stallTimeoutMs: 30, retryTimeoutMs: 200 }), true);
    const tl = new FakeTL();

    // 1. Active batch progress prevents false stall-retry on a slow 55ms asset (>30ms stallTimeoutMs)
    const largeProm = tl.loadTexture("maps/large_bg.webp");
    const sib1 = setTimeout(() => { tl.loadTexture("maps/sibling_1.webp"); }, 15);
    const sib2 = setTimeout(() => { tl.loadTexture("maps/sibling_2.webp"); }, 35);
    const largeRes = await largeProm;
    clearTimeout(sib1);
    clearTimeout(sib2);
    assert.equal(largeRes?.src, "maps/large_bg.webp", "slow asset finishes from primary load");
    assert.equal(warnings.length, 0, "no false stall warning when batch is making progress");
    assert.equal(seenUrls.some((u) => u.startsWith("maps/large_bg.webp?")), false, "no cache-bust duplicate fetch");

    // 2. When stall triggers on idle load, a late-finishing primary beats a hung retry
    const lateRes = await tl.loadTexture("maps/late_primary.webp");
    assert.equal(lateRes?.fromPrimary, true, "primary finishing during retry window must be accepted");
    assert.equal("maps/late_primary.webp?bust=1" in promiseCache, false, "superseded retry evicted from promiseCache");

    // 3. Truly hung URL still triggers recovery at hard cap (4 * 30ms = 120ms) even with ongoing sibling activity
    const ticker = setInterval(() => { tl.loadTexture("maps/sibling_tick.webp"); }, 15);
    try {
      const hungRes = await tl.loadTexture("maps/hard_hung.webp");
      assert.equal(hungRes?.recovered, true, "permanently hung URL recovers via hard cap despite sibling progress");
    } finally {
      clearInterval(ticker);
    }
  } finally {
    console.warn = prevWarn;
    _resetTextureLoaderPatchForTests();
    _resetWrapperRegistryForTests();
    globalThis.foundry = prevFoundry;
    globalThis.PIXI = prevPixi;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
  }
});

test("patchVideoCanPlayStagger bypasses rAF deferral while canvas.loading is true and resumes staggering afterward", async () => {
  const { patchVideoCanPlayStagger, _resetVideoBudgetStateForTests } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevPixi = globalThis.PIXI;
  const prevCanvas = globalThis.canvas;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevVid = PERF_CONFIG.perfVideoCulling;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetVideoBudgetStateForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfVideoCulling = true;

    const rafQueue = [];
    globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
    globalThis.cancelAnimationFrame = () => {};

    let ran = 0;
    class FakeVR {
      constructor() { this.destroyed = false; this.source = { removeEventListener() {} }; }
      _onCanPlay() { ran++; }
    }
    globalThis.PIXI = { VideoResource: FakeVR };
    assert.equal(patchVideoCanPlayStagger(), true);

    // During initial Canvas#draw() (canvas.loading === true): all videos initialize immediately without rAF stalls
    globalThis.canvas = { loading: true, ready: false };
    for (let i = 0; i < 5; i++) new FakeVR()._onCanPlay();
    assert.equal(ran, 5, "all video _onCanPlay callbacks run immediately during canvas.loading");
    assert.equal(rafQueue.length, 0, "no rAF deferral queued during initial scene draw");

    // After scene finishes loading (canvas.loading === false): burst staggering resumes
    globalThis.canvas = { loading: false, ready: true };
    ran = 0;
    for (let i = 0; i < 5; i++) new FakeVR()._onCanPlay();
    assert.equal(ran, 2, "runtime burst staggering limits synchronous uploads to 2 per frame");
    assert.equal(rafQueue.length, 1);
  } finally {
    _resetVideoBudgetStateForTests();
    _resetWrapperRegistryForTests();
    globalThis.PIXI = prevPixi;
    globalThis.canvas = prevCanvas;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfVideoCulling = prevVid;
  }
});

test("installStartupBootMicroCaches accelerates init->setup even with empyrea-api active and cleanly tears down before setup", async () => {
  const {
    installStartupBootMicroCaches,
    teardownStartupBootMicroCaches,
    patchActorAndRollMicroCaches,
    _resetActorMicroCachesForTests,
    _resetCompatWarnDedupForTests
  } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests, hasActiveWrapper } = await import("../scripts/wrapper.mjs");

  const prevGame = globalThis.game;
  const prevFoundry = globalThis.foundry;
  const prevConfig = globalThis.CONFIG;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetActorMicroCachesForTests();
    _resetCompatWarnDedupForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    let parseCalls = 0;
    let listFmtCalls = 0;
    let warnCalls = 0;
    class FakeNumericTerm { constructor(cfg) { this.number = cfg.number; } }
    class FakeActor {
      applyActiveEffects() {}
      getRollData() { return {}; }
    }
    globalThis.game = { modules: new Map([["empyrea-api", { active: true }]]) };
    globalThis.CONFIG = { Actor: { documentClass: FakeActor } };
    globalThis.foundry = {
      utils: { logCompatibilityWarning() { warnCalls++; } },
      helpers: { Localization: class { getListFormatter() { listFmtCalls++; return { format: (x) => x.join(",") }; } } },
      dice: {
        Roll: { parse(f) { parseCalls++; return [{ raw: f }]; } },
        terms: { NumericTerm: FakeNumericTerm }
      }
    };

    // During init (before Game#initializeDocuments): temporary boot wrappers accelerate Roll.parse / ListFormatter / compat warnings
    assert.equal(installStartupBootMicroCaches(), true);
    assert.equal(hasActiveWrapper("foundry.dice.Roll.parse"), true);
    const terms = globalThis.foundry.dice.Roll.parse("42");
    assert.equal(terms[0].number, 42);
    assert.equal(parseCalls, 0, "Roll.parse integer fast-path active during init->setup boot window");

    const loc = new globalThis.foundry.helpers.Localization();
    loc.lang = "ru";
    loc.getListFormatter();
    loc.getListFormatter();
    assert.equal(listFmtCalls, 1, "getListFormatter cached during boot window");

    globalThis.foundry.utils.logCompatibilityWarning("dep-msg");
    globalThis.foundry.utils.logCompatibilityWarning("dep-msg");
    assert.equal(warnCalls, 1, "compatibility warnings deduped during boot window");

    // At start of setup: teardown cleanly unregisters temporary cpu:boot:* wrappers so empyrea-api has zero conflicts
    const removed = teardownStartupBootMicroCaches();
    assert.ok(removed >= 3, "teardown removes all temporary boot wrapper slots");
    assert.equal(hasActiveWrapper("foundry.dice.Roll.parse"), false);
    assert.equal(hasActiveWrapper("foundry.helpers.Localization.prototype.getListFormatter"), false);
    assert.equal(patchActorAndRollMicroCaches(), false, "public patchActorAndRollMicroCaches still yields to empyrea-api");
  } finally {
    _resetActorMicroCachesForTests();
    _resetCompatWarnDedupForTests();
    _resetWrapperRegistryForTests();
    globalThis.game = prevGame;
    globalThis.foundry = prevFoundry;
    globalThis.CONFIG = prevConfig;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("TextureLoader stall recovery preserves live primary on fast retry null/error, settles fast when both fail, caps concurrent retries, and cleans late bustSrc cache", async () => {
  const { patchTextureLoaderConcurrency, _resetTextureLoaderPatchForTests } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevPixi = globalThis.PIXI;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevWarn = console.warn;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetTextureLoaderPatchForTests();
    PERF_CONFIG.perfEnabled = true;

    const promiseCache = {};
    const assetsCache = new Map();
    const bustRequests = [];
    const primaryResolvers = new Map();
    let resolveLateBust = null;
    let lateBustDestroyedWithBase = false;

    class FakeTL {
      setCache() {}
      async load() {}
      async loadTexture(src) {
        if (src.includes("?bust=1")) {
          bustRequests.push(src);
          if (src.startsWith("maps/signed_cdn.webp?")) {
            // Simulates signed CDN rejecting cache-bust query param immediately while primary is still streaming
            return null;
          }
          if (src.startsWith("maps/both_dead.webp?")) {
            throw new Error("404");
          }
          if (src.startsWith("maps/late_bust_leak.webp?")) {
            return new Promise((resolve) => {
              resolveLateBust = () => {
                const dup = {
                  src,
                  dup: true,
                  destroyed: false,
                  destroy(destroyBase) {
                    this.destroyed = true;
                    lateBustDestroyedWithBase = Boolean(destroyBase);
                  }
                };
                assetsCache.set(src, dup);
                resolve(dup);
              };
            });
          }
          return new Promise(() => {});
        }
        if (src === "maps/signed_cdn.webp") {
          return new Promise((resolve) => setTimeout(() => resolve({ src, fromPrimary: true }), 65));
        }
        if (src === "maps/both_dead.webp") {
          return new Promise((resolve) => setTimeout(() => resolve(null), 50));
        }
        if (src === "maps/late_bust_leak.webp") {
          return new Promise((resolve) => setTimeout(() => resolve({ src, fromPrimary: true }), 55));
        }
        if (src.startsWith("maps/slow_batch_")) {
          return new Promise((resolve) => { primaryResolvers.set(src, resolve); });
        }
        return { src, valid: true };
      }
    }

    globalThis.foundry = {
      canvas: { TextureLoader: FakeTL },
      utils: { getCacheBustURL: (s) => `${s}?bust=1` }
    };
    globalThis.PIXI = {
      Assets: {
        loader: { promiseCache },
        cache: {
          get: (k) => assetsCache.get(k),
          set: (k, v) => assetsCache.set(k, v),
          remove: (k) => assetsCache.delete(k)
        }
      }
    };
    console.warn = () => {};

    assert.equal(patchTextureLoaderConcurrency({ stallTimeoutMs: 25, retryTimeoutMs: 500, maxConcurrentRetries: 2 }), true);
    const tl = new FakeTL();

    // 1. Fast null from retry must NOT abort a live primary that finishes shortly after
    const signedRes = await tl.loadTexture("maps/signed_cdn.webp");
    assert.equal(signedRes?.fromPrimary, true, "live primary must survive a fast null/404 from cache-bust retry");

    // 2. When both primary and retry fail, settle immediately instead of waiting out 500ms retryTimeoutMs
    const t0 = performance.now();
    const deadRes = await tl.loadTexture("maps/both_dead.webp");
    const deadElapsed = performance.now() - t0;
    assert.equal(deadRes, null);
    assert.ok(deadElapsed < 250, `double-failure should settle immediately without waiting retryTimeoutMs (got ${Math.round(deadElapsed)}ms)`);

    // 3. Late-finishing retry after primary already won must clean up its duplicate bustSrc cache & destroy VRAM texture
    const leakRes = await tl.loadTexture("maps/late_bust_leak.webp");
    assert.equal(leakRes?.fromPrimary, true);
    resolveLateBust?.();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(assetsCache.has("maps/late_bust_leak.webp?bust=1"), false, "superseded bustSrc removed from PIXI.Assets.cache");
    assert.equal(lateBustDestroyedWithBase, true, "superseded duplicate lateAsset destroyed with baseTexture");

    // 4. Concurrent stall retries are capped at maxConcurrentRetries=2 so 4 slow assets do not launch 4 duplicate fetches
    bustRequests.length = 0;
    const batch = [0, 1, 2, 3].map((i) => tl.loadTexture(`maps/slow_batch_${i}.webp`));
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(bustRequests.length, 2, `at most maxConcurrentRetries=2 cache-bust retries should run concurrently (got ${bustRequests.length})`);
    for (const [u, resolve] of primaryResolvers) resolve({ src: u, recoveredFromPrimary: true });
    const batchRes = await Promise.all(batch);
    assert.equal(batchRes.every((r) => r?.recoveredFromPrimary === true), true, "all 4 slow assets still recover from primary");
  } finally {
    console.warn = prevWarn;
    _resetTextureLoaderPatchForTests();
    _resetWrapperRegistryForTests();
    globalThis.foundry = prevFoundry;
    globalThis.PIXI = prevPixi;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
  }
});

test("installStartupBootMicroCaches tears down automatically at end of Game#initializeDocuments before setup and restores Intl.NumberFormat for empyrea-api", async () => {
  const {
    installStartupBootMicroCaches,
    _resetActorMicroCachesForTests,
    _resetCompatWarnDedupForTests
  } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests, hasActiveWrapper } = await import("../scripts/wrapper.mjs");

  const prevGame = globalThis.game;
  const prevFoundry = globalThis.foundry;
  const prevConfig = globalThis.CONFIG;
  const prevLw = globalThis.libWrapper;
  const prevIntlNf = globalThis.Intl.NumberFormat;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetActorMicroCachesForTests();
    _resetCompatWarnDedupForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    let parseCalls = 0;
    let bootActiveDuringInitDocs = false;
    class FakeNumericTerm { constructor(cfg) { this.number = cfg.number; } }
    class FakeActor {
      applyActiveEffects() {}
      getRollData() { return {}; }
    }
    class FakeGame {
      initializeDocuments() {
        const res = globalThis.foundry.dice.Roll.parse("7");
        bootActiveDuringInitDocs = (res[0]?.number === 7 && parseCalls === 0 && Boolean(globalThis.Intl.NumberFormat._blCached));
      }
    }

    globalThis.game = { modules: new Map([["empyrea-api", { active: true }]]) };
    globalThis.CONFIG = { Actor: { documentClass: FakeActor } };
    globalThis.foundry = {
      Game: FakeGame,
      utils: { logCompatibilityWarning() {} },
      helpers: { Localization: class { getListFormatter() { return {}; } } },
      dice: {
        Roll: { parse(f) { parseCalls++; return [{ raw: f }]; } },
        terms: { NumericTerm: FakeNumericTerm }
      }
    };

    assert.equal(installStartupBootMicroCaches(), true);
    assert.equal(hasActiveWrapper("foundry.Game.prototype.initializeDocuments"), true);

    // Run Game#initializeDocuments() (which executes BEFORE Hooks.callAll("setup"))
    new FakeGame().initializeDocuments();

    assert.equal(bootActiveDuringInitDocs, true, "boot micro-caches and Intl cache must be active during initializeDocuments()");
    // Immediately after initializeDocuments() returns (BEFORE any module's setup hook runs):
    assert.equal(hasActiveWrapper("foundry.dice.Roll.parse"), false, "Roll.parse boot wrapper torn down before setup");
    assert.equal(hasActiveWrapper("foundry.helpers.Localization.prototype.getListFormatter"), false, "ListFormatter boot wrapper torn down before setup");
    assert.equal(hasActiveWrapper("foundry.Game.prototype.initializeDocuments"), false, "initDocsScope wrapper torn down before setup");
    assert.equal(globalThis.Intl.NumberFormat, prevIntlNf, "Intl.NumberFormat restored so empyrea-api does not double-wrap it in setup");
  } finally {
    _resetActorMicroCachesForTests();
    _resetCompatWarnDedupForTests();
    _resetWrapperRegistryForTests();
    globalThis.Intl.NumberFormat = prevIntlNf;
    globalThis.game = prevGame;
    globalThis.foundry = prevFoundry;
    globalThis.CONFIG = prevConfig;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("TextureLoader stall retry queue avoids starvation for >=3 stalled textures while letting live primaries finish without retry", async () => {
  const { patchTextureLoaderConcurrency, _resetTextureLoaderPatchForTests } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevPixi = globalThis.PIXI;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevWarn = console.warn;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetTextureLoaderPatchForTests();
    PERF_CONFIG.perfEnabled = true;

    const promiseCache = {};
    const assetsCache = new Map();
    let inFlightRetries = 0;
    let peakRetries = 0;
    const retryStarted = [];
    const retryResolvers = new Map();
    const primaryResolvers = new Map();

    class FakeTL {
      async load() {}
      async loadTexture(src) {
        if (src.includes("?bust=1")) {
          retryStarted.push(src);
          inFlightRetries++;
          if (inFlightRetries > peakRetries) peakRetries = inFlightRetries;
          return new Promise((resolve) => {
            retryResolvers.set(src, (val) => {
              inFlightRetries--;
              resolve(val);
            });
          });
        }
        return new Promise((resolve) => {
          primaryResolvers.set(src, resolve);
        });
      }
    }

    globalThis.foundry = {
      canvas: { TextureLoader: FakeTL },
      utils: { getCacheBustURL: (s) => `${s}?bust=1` }
    };
    globalThis.PIXI = {
      Assets: {
        loader: { promiseCache },
        cache: {
          get: (k) => assetsCache.get(k),
          set: (k, v) => assetsCache.set(k, v),
          remove: (k) => assetsCache.delete(k)
        }
      }
    };
    console.warn = () => {};

    assert.equal(patchTextureLoaderConcurrency({ stallTimeoutMs: 20, retryTimeoutMs: 250, maxConcurrentRetries: 2 }), true);
    const tl = new FakeTL();

    // Case A: 4 completely hung primaries -> first 2 retry immediately, 3rd & 4th wait in queue and recover once slots free up
    const hungBatch = [0, 1, 2, 3].map((i) => tl.loadTexture(`maps/hung_${i}.webp`));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(retryStarted.length, 2, "only 2 retries start concurrently initially");
    assert.equal(peakRetries, 2, "peak concurrent retries capped at 2");

    // Finish retry 0 -> slot immediately handed off to 3rd texture (hung_2)
    retryResolvers.get("maps/hung_0.webp?bust=1")({ src: "maps/hung_0.webp", fromRetry: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(retryStarted.length, 3, "3rd stalled texture acquires freed slot and starts retry");
    assert.equal(peakRetries, 2, "peak concurrency never exceeds maxConcurrentRetries=2");

    // Finish retry 1 -> slot handed off to 4th texture (hung_3)
    retryResolvers.get("maps/hung_1.webp?bust=1")({ src: "maps/hung_1.webp", fromRetry: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(retryStarted.length, 4, "4th stalled texture acquires freed slot and starts retry");
    assert.equal(peakRetries, 2, "peak concurrency still capped at 2");

    retryResolvers.get("maps/hung_2.webp?bust=1")({ src: "maps/hung_2.webp", fromRetry: true });
    retryResolvers.get("maps/hung_3.webp?bust=1")({ src: "maps/hung_3.webp", fromRetry: true });
    const hungRes = await Promise.all(hungBatch);
    assert.equal(hungRes.every((r) => r?.fromRetry === true), true, "all 4 stalled textures recover via queued retry");

    // Case B: Queued textures whose primary arrives before a slot opens finish immediately without spawning retries
    retryStarted.length = 0;
    retryResolvers.clear();
    primaryResolvers.clear();
    const mixedBatch = [0, 1, 2, 3].map((i) => tl.loadTexture(`maps/mixed_${i}.webp`));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(retryStarted.length, 2, "first 2 occupy retry slots while 2 and 3 wait in queue");

    // Live primaries for queued textures 2 and 3 arrive before slots free up
    primaryResolvers.get("maps/mixed_2.webp")({ src: "maps/mixed_2.webp", fromPrimary: true });
    primaryResolvers.get("maps/mixed_3.webp")({ src: "maps/mixed_3.webp", fromPrimary: true });
    const [r2, r3] = await Promise.all([mixedBatch[2], mixedBatch[3]]);
    assert.equal(r2?.fromPrimary, true, "queued texture 2 resolves from live primary");
    assert.equal(r3?.fromPrimary, true, "queued texture 3 resolves from live primary");

    // Now free slots 0 and 1 -> no extra retries should be spawned for already-resolved 2 and 3
    retryResolvers.get("maps/mixed_0.webp?bust=1")({ src: "maps/mixed_0.webp", fromRetry: true });
    retryResolvers.get("maps/mixed_1.webp?bust=1")({ src: "maps/mixed_1.webp", fromRetry: true });
    const [r0, r1] = await Promise.all([mixedBatch[0], mixedBatch[1]]);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(r0?.fromRetry, true);
    assert.equal(r1?.fromRetry, true);
    assert.equal(retryStarted.length, 2, "resolved queued primaries must not trigger retries when slots later free up");

    // Case C: Queued texture that exceeds extendedWait leaves the queue cleanly and returns null BEFORE slot frees up
    globalThis.libWrapper.unregister("boundless", "foundry.canvas.TextureLoader.prototype.load");
    globalThis.libWrapper.unregister("boundless", "foundry.canvas.TextureLoader.prototype.loadTexture");
    _resetTextureLoaderPatchForTests();
    _resetWrapperRegistryForTests();
    assert.equal(patchTextureLoaderConcurrency({ stallTimeoutMs: 15, retryTimeoutMs: 60, maxConcurrentRetries: 1 }), true);
    retryStarted.length = 0;
    retryResolvers.clear();
    primaryResolvers.clear();
    const q0Prom = tl.loadTexture("maps/qtimeout_0.webp");
    const q1Prom = tl.loadTexture("maps/qtimeout_1.webp");
    const q2Prom = tl.loadTexture("maps/qtimeout_2.webp");
    // Wait until q0 takes the single slot (~15ms) and q1/q2 enter the wait queue
    await new Promise((r) => setTimeout(r, 35));
    assert.deepEqual(retryStarted, ["maps/qtimeout_0.webp?bust=1"]);
    // Trigger progress via an unrelated quick load so q0's activity-aware retryWait extends past 75ms
    const pingProm = tl.loadTexture("maps/qtimeout_ping.webp");
    await Promise.resolve();
    primaryResolvers.get("maps/qtimeout_ping.webp")({ src: "maps/qtimeout_ping.webp", ok: true });
    await pingProm;
    await new Promise((r) => setTimeout(r, 55));
    // Now ~90ms elapsed: resolve q0's retry so q1 acquires the slot at ~90ms (holding it until >=150ms),
    // while q2's extendedWait maxTotalMs (started at ~15ms, max=120ms -> ~135ms) expires first!
    retryResolvers.get("maps/qtimeout_0.webp?bust=1")({ src: "maps/qtimeout_0.webp", fromRetry: true });
    assert.equal((await q0Prom)?.fromRetry, true);
    const q2Res = await q2Prom;
    assert.equal(q2Res, null, "queued waiter exceeding extendedWait must exit cleanly with null while slot is still occupied");
    assert.equal(retryStarted.includes("maps/qtimeout_2.webp?bust=1"), false, "timed-out queued waiter must never launch a retry");
    // Finish q1's retry so no slots or timers leak
    retryResolvers.get("maps/qtimeout_1.webp?bust=1")({ src: "maps/qtimeout_1.webp", fromRetry: true });
    assert.equal((await q1Prom)?.fromRetry, true);

    // Case D: Queued texture whose primary resolves null/rejects while queued still gets rescued by queued retry,
    // and settles immediately if the queued retry also fails.
    globalThis.libWrapper.unregister("boundless", "foundry.canvas.TextureLoader.prototype.load");
    globalThis.libWrapper.unregister("boundless", "foundry.canvas.TextureLoader.prototype.loadTexture");
    _resetTextureLoaderPatchForTests();
    _resetWrapperRegistryForTests();
    assert.equal(patchTextureLoaderConcurrency({ stallTimeoutMs: 15, retryTimeoutMs: 400, maxConcurrentRetries: 1 }), true);
    retryStarted.length = 0;
    retryResolvers.clear();
    primaryResolvers.clear();
    const d0 = tl.loadTexture("maps/qfail_0.webp");
    const d1 = tl.loadTexture("maps/qfail_1.webp");
    const d2 = tl.loadTexture("maps/qfail_2.webp");
    await new Promise((r) => setTimeout(r, 35));
    assert.deepEqual(retryStarted, ["maps/qfail_0.webp?bust=1"]);
    // Both queued primaries fail with null while waiting for the slot
    primaryResolvers.get("maps/qfail_1.webp")(null);
    primaryResolvers.get("maps/qfail_2.webp")(null);
    await new Promise((r) => setTimeout(r, 15));
    // Free slot 0 -> d1 gets slot and is rescued by retry
    retryResolvers.get("maps/qfail_0.webp?bust=1")({ src: "maps/qfail_0.webp", fromRetry: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(retryStarted.includes("maps/qfail_1.webp?bust=1"), true, "queued texture with failed primary still retries on freed slot");
    retryResolvers.get("maps/qfail_1.webp?bust=1")({ src: "maps/qfail_1.webp", rescued: true });
    assert.equal((await d1)?.rescued, true, "queued texture with failed primary rescued by retry");
    // Slot now hands off to d2 -> if its retry also returns null, it must settle immediately without waiting 400ms
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(retryStarted.includes("maps/qfail_2.webp?bust=1"), true);
    const tFail0 = performance.now();
    retryResolvers.get("maps/qfail_2.webp?bust=1")(null);
    assert.equal(await d2, null);
    assert.ok(performance.now() - tFail0 < 150, "queued double-failure settles immediately without waiting retryTimeoutMs");
    await d0;
  } finally {
    console.warn = prevWarn;
    _resetTextureLoaderPatchForTests();
    _resetWrapperRegistryForTests();
    globalThis.foundry = prevFoundry;
    globalThis.PIXI = prevPixi;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
  }
});

test("TextureLoader lateAsset cleanup uses PIXI.Assets.unload, falls back to cache.remove+destroy, and never destroys shared baseTexture", async () => {
  const { patchTextureLoaderConcurrency, _resetTextureLoaderPatchForTests } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevPixi = globalThis.PIXI;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevWarn = console.warn;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetTextureLoaderPatchForTests();
    PERF_CONFIG.perfEnabled = true;

    const promiseCache = {};
    const assetsCache = new Map();
    const unloadedKeys = [];
    const lateResolvers = new Map();
    const sharedBase = { id: "shared-base", destroyed: false };
    let unloadMode = "ok";
    let unloadSawPromiseCacheEntry = false;

    class FakeTL {
      async load() {}
      async loadTexture(src) {
        if (src.includes("?bust=1")) {
          const p = new Promise((resolve) => { lateResolvers.set(src, resolve); });
          promiseCache[src] = { promise: p };
          return p;
        }
        if (src === "maps/timeout_late_bust.webp") {
          return new Promise(() => {});
        }
        if (src === "maps/shared_base.webp") {
          return new Promise((resolve) => setTimeout(() => resolve({ src, baseTexture: sharedBase, fromPrimary: true }), 45));
        }
        return new Promise((resolve) => setTimeout(() => resolve({ src, baseTexture: { id: `primary-${src}` }, fromPrimary: true }), 45));
      }
    }

    globalThis.foundry = {
      canvas: { TextureLoader: FakeTL },
      utils: { getCacheBustURL: (s) => `${s}?bust=1` }
    };
    globalThis.PIXI = {
      Assets: {
        loader: { promiseCache },
        cache: {
          has: (k) => assetsCache.has(k),
          get: (k) => assetsCache.get(k),
          set: (k, v) => assetsCache.set(k, v),
          remove: (k) => assetsCache.delete(k)
        },
        unload: async (k) => {
          unloadedKeys.push(k);
          if (unloadMode === "reject") throw new Error("unload failed");
          const item = assetsCache.get(k);
          assetsCache.delete(k);
          // Mirror real PixiJS v7 Loader#unload: parser.unload only runs if promiseCache still holds the entry!
          if (unloadMode === "ok" && promiseCache[k]) {
            unloadSawPromiseCacheEntry = true;
            delete promiseCache[k];
            if (item) item.destroyed = true;
          }
        }
      }
    };
    console.warn = () => {};

    assert.equal(patchTextureLoaderConcurrency({ stallTimeoutMs: 15, retryTimeoutMs: 300, maxConcurrentRetries: 2 }), true);
    const tl = new FakeTL();

    // 1. Distinct lateAsset with real PixiJS v7 PIXI.Assets.unload -> promiseCache must stay intact until unload runs
    unloadMode = "ok";
    unloadSawPromiseCacheEntry = false;
    const res1 = await tl.loadTexture("maps/unload_ok.webp");
    assert.equal(res1?.fromPrimary, true);
    let destroyCalls1 = 0;
    const late1 = {
      baseTexture: { id: "dup-1", destroyed: false },
      destroyed: false,
      destroy() { destroyCalls1++; this.destroyed = true; }
    };
    assetsCache.set("maps/unload_ok.webp?bust=1", late1);
    lateResolvers.get("maps/unload_ok.webp?bust=1")(late1);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unloadedKeys, ["maps/unload_ok.webp?bust=1"], "PIXI.Assets.unload called for distinct lateAsset");
    assert.equal(unloadSawPromiseCacheEntry, true, "promiseCache entry must NOT be evicted before PIXI.Assets.unload runs");
    assert.equal("maps/unload_ok.webp?bust=1" in promiseCache, false, "promiseCache entry cleaned up after unload");
    assert.equal(assetsCache.has("maps/unload_ok.webp?bust=1"), false);
    assert.equal(destroyCalls1, 0, "does not double-destroy when PIXI.Assets.unload already destroyed asset");

    // 2. When PIXI.Assets.unload rejects, fallback removes cache entry, destroys lateAsset(true), and evicts promiseCache
    unloadMode = "reject";
    const res2 = await tl.loadTexture("maps/unload_reject.webp");
    assert.equal(res2?.fromPrimary, true);
    let destroyArg2 = null;
    const late2 = {
      baseTexture: { id: "dup-2", destroyed: false },
      destroyed: false,
      destroy(arg) { destroyArg2 = arg; this.destroyed = true; }
    };
    assetsCache.set("maps/unload_reject.webp?bust=1", late2);
    lateResolvers.get("maps/unload_reject.webp?bust=1")(late2);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(assetsCache.has("maps/unload_reject.webp?bust=1"), false, "fallback removes bustSrc from PIXI.Assets.cache");
    assert.equal("maps/unload_reject.webp?bust=1" in promiseCache, false, "fallback evicts promiseCache");
    assert.equal(destroyArg2, true, "fallback destroys lateAsset with destroyBase=true");

    // 3. Spritesheet-like lateAsset (no `.destroyed` property, only `.baseTexture`) when unload is a no-op -> fallback still destroys it
    unloadMode = "noop";
    const resSheet = await tl.loadTexture("maps/unload_sheet.webp");
    assert.equal(resSheet?.fromPrimary, true);
    let sheetDestroyArg = null;
    const sheetBase = { id: "sheet-base", destroyed: false };
    const lateSheet = {
      baseTexture: sheetBase,
      destroy(destroyBase) {
        sheetDestroyArg = destroyBase;
        if (destroyBase) sheetBase.destroyed = true;
        this.baseTexture = null;
      }
    };
    assetsCache.set("maps/unload_sheet.webp?bust=1", lateSheet);
    lateResolvers.get("maps/unload_sheet.webp?bust=1")(lateSheet);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sheetDestroyArg, true, "Spritesheet-like asset without .destroyed must still be destroyed by fallback");
    assert.equal(sheetBase.destroyed, true);

    // 4. Shared baseTexture between winner and lateAsset must NEVER be unloaded or destroyed
    unloadMode = "ok";
    unloadedKeys.length = 0;
    const res3 = await tl.loadTexture("maps/shared_base.webp");
    assert.equal(res3?.fromPrimary, true);
    let sharedDestroyed = false;
    const lateShared = {
      baseTexture: sharedBase,
      destroyed: false,
      destroy() { sharedDestroyed = true; }
    };
    assetsCache.set("maps/shared_base.webp?bust=1", lateShared);
    lateResolvers.get("maps/shared_base.webp?bust=1")(lateShared);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unloadedKeys.length, 0, "must not unload when lateAsset shares winner.asset.baseTexture");
    assert.equal(sharedDestroyed, false, "must not destroy when lateAsset shares winner.asset.baseTexture");

    // 5. Timed-out retry that resolves late with a distinct asset must also be unloaded instead of leaking VRAM
    globalThis.libWrapper.unregister("boundless", "foundry.canvas.TextureLoader.prototype.load");
    globalThis.libWrapper.unregister("boundless", "foundry.canvas.TextureLoader.prototype.loadTexture");
    _resetTextureLoaderPatchForTests();
    _resetWrapperRegistryForTests();
    assert.equal(patchTextureLoaderConcurrency({ stallTimeoutMs: 15, retryTimeoutMs: 30, maxConcurrentRetries: 2 }), true);
    unloadMode = "ok";
    unloadedKeys.length = 0;
    const resTimeout = await tl.loadTexture("maps/timeout_late_bust.webp");
    assert.equal(resTimeout, null);
    const lateAfterTimeout = {
      baseTexture: { id: "timeout-dup", destroyed: false },
      destroyed: false,
      destroy() { this.destroyed = true; }
    };
    assetsCache.set("maps/timeout_late_bust.webp?bust=1", lateAfterTimeout);
    lateResolvers.get("maps/timeout_late_bust.webp?bust=1")(lateAfterTimeout);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unloadedKeys, ["maps/timeout_late_bust.webp?bust=1"], "late retry resolving after timeout must be unloaded");
    assert.equal(lateAfterTimeout.destroyed, true);
    assert.equal("maps/timeout_late_bust.webp?bust=1" in promiseCache, false);
  } finally {
    console.warn = prevWarn;
    _resetTextureLoaderPatchForTests();
    _resetWrapperRegistryForTests();
    globalThis.foundry = prevFoundry;
    globalThis.PIXI = prevPixi;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
  }
});

test("installStartupBootMicroCaches skips Intl.NumberFormat when ag-perf-core is active and handles async Game#initializeDocuments safely", async () => {
  const {
    installStartupBootMicroCaches,
    _resetActorMicroCachesForTests,
    _resetCompatWarnDedupForTests
  } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests, hasActiveWrapper } = await import("../scripts/wrapper.mjs");

  const prevGame = globalThis.game;
  const prevFoundry = globalThis.foundry;
  const prevConfig = globalThis.CONFIG;
  const prevLw = globalThis.libWrapper;
  const prevIntlNf = globalThis.Intl.NumberFormat;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetActorMicroCachesForTests();
    _resetCompatWarnDedupForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    class FakeNumericTerm { constructor(cfg) { this.number = cfg.number; } }
    class FakeActor {
      applyActiveEffects() {}
      getRollData() { return {}; }
    }

    // 1. When ag-perf-core is active, Intl.NumberFormat must NOT be wrapped
    globalThis.game = { modules: new Map([["ag-perf-core", { active: true }]]) };
    globalThis.CONFIG = { Actor: { documentClass: FakeActor } };
    globalThis.foundry = {
      utils: { logCompatibilityWarning() {} },
      helpers: { Localization: class { getListFormatter() { return {}; } } },
      dice: {
        Roll: { parse(f) { return [{ raw: f }]; } },
        terms: { NumericTerm: FakeNumericTerm }
      }
    };
    assert.equal(installStartupBootMicroCaches(), false);
    assert.equal(globalThis.Intl.NumberFormat, prevIntlNf, "ag-perf-core active must leave Intl.NumberFormat unwrapped");
    assert.equal(hasActiveWrapper("foundry.dice.Roll.parse"), false);

    // 2. When Game#initializeDocuments returns a Promise (resolve), teardown waits until Promise settles
    _resetActorMicroCachesForTests();
    _resetWrapperRegistryForTests();
    let resolveInitDocs = null;
    class AsyncGame {
      initializeDocuments() {
        return new Promise((resolve) => { resolveInitDocs = resolve; });
      }
    }
    globalThis.game = { modules: new Map([["empyrea-api", { active: true }]]) };
    globalThis.foundry.Game = AsyncGame;

    assert.equal(installStartupBootMicroCaches(), true);
    const p = new AsyncGame().initializeDocuments();
    assert.equal(hasActiveWrapper("foundry.dice.Roll.parse"), true, "boot wrappers stay active while async initializeDocuments is pending");
    assert.equal(Boolean(globalThis.Intl.NumberFormat._blCached), true, "Intl cache stays active while async initializeDocuments is pending");

    resolveInitDocs("done");
    const initResult = await p;
    assert.equal(initResult, "done", "async initializeDocuments return value preserved");
    assert.equal(hasActiveWrapper("foundry.dice.Roll.parse"), false, "boot wrappers torn down after async initializeDocuments resolves");
    assert.equal(hasActiveWrapper("foundry.Game.prototype.initializeDocuments"), false, "initDocsScope torn down after resolve");
    assert.equal(globalThis.Intl.NumberFormat, prevIntlNf, "Intl.NumberFormat restored after async resolve");

    // 3. When Game#initializeDocuments returns a rejecting Promise, teardown still runs cleanly
    _resetActorMicroCachesForTests();
    _resetWrapperRegistryForTests();
    let rejectInitDocs = null;
    class RejectingGame {
      initializeDocuments() {
        return new Promise((_, reject) => { rejectInitDocs = reject; });
      }
    }
    globalThis.foundry.Game = RejectingGame;
    assert.equal(installStartupBootMicroCaches(), true);
    const pReject = new RejectingGame().initializeDocuments();
    assert.equal(hasActiveWrapper("foundry.dice.Roll.parse"), true);
    rejectInitDocs(new Error("boom"));
    await assert.rejects(pReject, /boom/);
    assert.equal(hasActiveWrapper("foundry.dice.Roll.parse"), false, "boot wrappers torn down after async initializeDocuments rejects");
    assert.equal(globalThis.Intl.NumberFormat, prevIntlNf, "Intl.NumberFormat restored after async reject");

    // 4. Custom thenable without `.finally` (resolve & reject) still tears down cleanly without unhandled rejections
    _resetActorMicroCachesForTests();
    _resetWrapperRegistryForTests();
    class ThenableGame {
      initializeDocuments(shouldReject = false) {
        return {
          then(onFulfilled, onRejected) {
            setTimeout(() => {
              if (shouldReject) onRejected(new Error("thenable-boom"));
              else onFulfilled("thenable-ok");
            }, 5);
          }
        };
      }
    }
    globalThis.foundry.Game = ThenableGame;
    assert.equal(installStartupBootMicroCaches(), true);
    const tOk = new ThenableGame().initializeDocuments(false);
    assert.equal(hasActiveWrapper("foundry.dice.Roll.parse"), true);
    assert.equal(await tOk, "thenable-ok");
    assert.equal(hasActiveWrapper("foundry.dice.Roll.parse"), false);
    assert.equal(globalThis.Intl.NumberFormat, prevIntlNf);

    _resetActorMicroCachesForTests();
    _resetWrapperRegistryForTests();
    assert.equal(installStartupBootMicroCaches(), true);
    const tErr = new ThenableGame().initializeDocuments(true);
    assert.equal(hasActiveWrapper("foundry.dice.Roll.parse"), true);
    await assert.rejects(tErr, /thenable-boom/);
    assert.equal(hasActiveWrapper("foundry.dice.Roll.parse"), false);
    assert.equal(globalThis.Intl.NumberFormat, prevIntlNf);
  } finally {
    _resetActorMicroCachesForTests();
    _resetCompatWarnDedupForTests();
    _resetWrapperRegistryForTests();
    globalThis.Intl.NumberFormat = prevIntlNf;
    globalThis.game = prevGame;
    globalThis.foundry = prevFoundry;
    globalThis.CONFIG = prevConfig;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

// ===========================================================================
// 1.5.0 Global Parity & Module-Compat Audit Regression Tests
// ===========================================================================

test("CRITICAL: patchActorFastResourceReset never doubles armor.magicalBonus and never skips resource-formula items", async () => {
  const { patchActorFastResourceReset, isSkippableResourceItem } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    class FakeItem {
      constructor(id, type, system, actor) {
        this.id = id;
        this.type = type;
        this.parent = actor;
        this._source = { system: structuredClone(system) };
        this.system = structuredClone(system);
        this.effects = new Map();
        this.initCalls = 0;
        this.prepCalls = 0;
      }
      _initialize() {
        this.initCalls++;
        this.system = structuredClone(this._source.system);
      }
      _safePrepareData() {
        this.prepCalls++;
      }
      prepareFinalAttributes() {
        if (this.type === "equipment" && this.system.armor?.magicalBonus) {
          this.system.armor.value += this.system.armor.magicalBonus;
        }
      }
    }

    class FakeEmbeddedCollection extends Map {
      constructor(actor, items) {
        super();
        this.name = "items";
        this.model = actor;
        this._initialized = true;
        this._source = items.map((it) => it._source);
        for (const it of items) this.set(it.id, it);
      }
      initialize() {
        for (const it of this.values()) it._initialize();
      }
    }

    class FakeActor {
      constructor() {
        this.name = "Paladin";
        this.type = "character";
        this.system = {
          attributes: {
            hp: { value: 60, max: 60, effectiveMax: 60 },
            ac: { value: 10 },
            attunement: { value: 0 }
          }
        };
        this.effects = new Map();
        this.identifiedItems = new Map();
        this.sourcedItems = new Map();
        const list = [
          new FakeItem("armor1", "equipment", { equipped: true, armor: { value: 18, magicalBonus: 2 } }, this),
          new FakeItem("shield1", "equipment", { equipped: true, armor: { value: 2, magicalBonus: 1 } }, this),
          new FakeItem("hb1", "feat", { formula: "@attributes.hp.value + 2" }, this)
        ];
        for (let i = 0; i < 6; i++) {
          list.push(new FakeItem(`loot${i}`, "loot", { quantity: 1 }, this));
        }
        this.items = new FakeEmbeddedCollection(this, list);
      }
      allApplicableEffects() { return this.effects.values(); }
      updateSource(changes) {
        if (changes?.system?.attributes?.hp?.value !== undefined) {
          this.system.attributes.hp.value = changes.system.attributes.hp.value;
        }
        this.reset();
        return changes;
      }
      reset() {
        this.items.initialize();
        this.prepareData();
      }
      prepareEmbeddedDocuments() {
        for (const it of this.items.values()) it._safePrepareData();
      }
      prepareData() {
        this.prepareEmbeddedDocuments();
        // Mirrors dnd5e AttributesFields.prepareArmorClass reading `armor.value + magicalBonus` BEFORE `prepareFinalAttributes()`
        const armor = this.items.get("armor1");
        const shield = this.items.get("shield1");
        const acArmor = armor.system.armor.value + (armor.system.armor.magicalBonus || 0);
        const acShield = shield.system.armor.value + (shield.system.armor.magicalBonus || 0);
        this.system.attributes.ac.value = acArmor + acShield;
        for (const it of this.items.values()) it.prepareFinalAttributes();
      }
    }

    globalThis.CONFIG = { Actor: { documentClass: FakeActor }, Item: { documentClass: FakeItem } };
    globalThis.foundry = {
      documents: { Actor: FakeActor, Item: FakeItem },
      abstract: { EmbeddedCollection: FakeEmbeddedCollection }
    };
    assert.equal(patchActorFastResourceReset(), true);

    const actor = new FakeActor();
    // Initial full prepare (matches world load)
    actor.reset();
    assert.equal(actor.system.attributes.ac.value, 23, "initial AC = 18+2 + 2+1 = 23");
    assert.equal(actor.items.get("armor1").system.armor.value, 20, "prepareFinalAttributes mutated armor.value to 20");
    assert.equal(actor.items.get("shield1").system.armor.value, 3, "prepareFinalAttributes mutated shield.value to 3");

    assert.equal(isSkippableResourceItem(actor.items.get("armor1")), false, "magic armor must not be skipped");
    assert.equal(isSkippableResourceItem(actor.items.get("shield1")), false, "magic shield must not be skipped");
    assert.equal(isSkippableResourceItem(actor.items.get("hb1")), false, "item with @attributes.hp.value formula must not be skipped");
    assert.equal(isSkippableResourceItem(actor.items.get("loot0")), true, "plain loot item can be skipped");

    const lootInitBefore = actor.items.get("loot0").initCalls;
    const lootPrepBefore = actor.items.get("loot0").prepCalls;

    // Take HP damage twice (60 -> 50 -> 45, staying above 50% threshold)
    actor.updateSource({ system: { attributes: { hp: { value: 50 } } } });
    assert.equal(actor.system.attributes.ac.value, 23, "AC stays 23 after first HP damage (never grows to 26)");
    actor.updateSource({ system: { attributes: { hp: { value: 45 } } } });
    assert.equal(actor.system.attributes.ac.value, 23, "AC stays 23 after repeated HP damage");
    assert.equal(actor.items.get("loot0").initCalls, lootInitBefore, "plain loot items still skip _initialize");
    assert.equal(actor.items.get("loot0").prepCalls, lootPrepBefore, "plain loot items still skip _safePrepareData");
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("HIGH: actorFinalRollDataCache invalidates on v14 ActiveEffect.applyChange, _prepareSpellcasting, super.applyActiveEffects, and isolates nested objects", async () => {
  const { patchActorAndRollMicroCaches, _resetActorMicroCachesForTests } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG, perfStats } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevGame = globalThis.game;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    _resetActorMicroCachesForTests();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    globalThis.game = { modules: new Map() };

    class FakeActiveEffect {
      static applyChange(doc, change) {
        if (change.key === "attributes.prof") doc.system.attributes.prof = change.value;
      }
    }

    let rawRollDataCalls = 0;
    let seenSpellMaxAfterPrep = null;
    let seenProfAfterApplyChange = null;
    let seenStatusesInFinalEval = null;

    class BaseActor {
      applyActiveEffects(phase) {
        if (phase === "final") {
          FakeActiveEffect.applyChange(this, { key: "attributes.prof", value: 4 });
          seenProfAfterApplyChange = this.getRollData().attributes.prof;
          // Simulate status mutation inside super.applyActiveEffects without applyChange
          this.statuses.add("blessed");
        }
      }
    }

    class FakeActor5e extends BaseActor {
      constructor() {
        super();
        this.system = { attributes: { prof: 2 }, spells: { spell1: { max: 0 } } };
        this.statuses = new Set();
      }
      _prepareSpellcasting() {
        this.system.spells.spell1.max = 4;
      }
      getRollData({ deterministic = false } = {}) {
        rawRollDataCalls++;
        const statuses = {};
        for (const s of this.statuses) statuses[s] = 1;
        return {
          attributes: { prof: this.system.attributes.prof },
          spells: { spell1: { max: this.system.spells.spell1.max } },
          statuses,
          det: deterministic
        };
      }
      applyActiveEffects(phase) {
        if (phase === "final") {
          const r1 = this.getRollData();
          // Mutate nested plain objects in returned rollData — must not poison cache!
          r1.attributes.prof = 999;
          r1.statuses.poisoned = 1;
          const r2 = this.getRollData();
          assert.equal(r2.attributes.prof, 2, "nested plain objects in cached rollData must be isolated");
          assert.equal(r2.statuses.poisoned, undefined, "mutating r1.statuses must not leak into r2");
          this._prepareSpellcasting();
          seenSpellMaxAfterPrep = this.getRollData().spells.spell1.max;
        }
        super.applyActiveEffects(phase);
        if (phase === "final") {
          seenStatusesInFinalEval = this.getRollData().statuses;
        }
      }
    }

    globalThis.CONFIG = {
      Actor: { documentClass: FakeActor5e },
      ActiveEffect: { documentClass: FakeActiveEffect }
    };
    globalThis.foundry = {
      documents: { Actor: BaseActor, ActiveEffect: FakeActiveEffect }
    };

    assert.equal(patchActorAndRollMicroCaches(), true);
    const hitsBefore = perfStats.actorRollDataHits;
    const actor = new FakeActor5e();
    actor.applyActiveEffects("final");

    assert.equal(perfStats.actorRollDataHits, hitsBefore + 1, "r2 hit the final-phase cache before invalidation");
    assert.equal(seenSpellMaxAfterPrep, 4, "_prepareSpellcasting invalidated cached rollData");
    assert.equal(seenProfAfterApplyChange, 4, "v14 ActiveEffect.applyChange invalidated cached rollData");
    assert.equal(seenStatusesInFinalEval.blessed, 1, "super.applyActiveEffects invalidated cached rollData before final evaluateCondition");
    assert.equal(rawRollDataCalls, 4, "exact 4 misses (initial, post-spellcasting, post-applyChange, post-superApply)");
  } finally {
    _resetActorMicroCachesForTests();
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.game = prevGame;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("HIGH compat (Showstopper): perf-vision-worker bypasses worker and sync sweep cache when level has a Showstopper vertical sight door", async () => {
  const { hasShowstopperVerticalSightDoor, buildSyncSweepCacheKey, invalidateVisionWorkerState } = await import("../scripts/perf-vision-worker.mjs");
  const prevGame = globalThis.game;
  const prevFoundry = globalThis.foundry;

  try {
    invalidateVisionWorkerState();
    let dlEnabled = true;
    globalThis.game = {
      modules: new Map([
        ["showstopper", { active: true, api: { doorLighting: { isEnabled: () => dlEnabled } } }]
      ])
    };
    globalThis.foundry = { canvas: { geometry: { edges: { CanvasEdges: { prototype: {} } } } } };

    const vertDoorWall = { door: 1, sight: 20, animation: { type: "ascend" }, levels: new Set(["lvl1"]) };
    const swingDoorWall = { door: 1, sight: 20, animation: { type: "swing" }, levels: new Set(["lvl1"]) };
    const sceneWithVert = { id: "s1", walls: [swingDoorWall, vertDoorWall], dimensions: { sceneRect: { x: 0, y: 0, width: 1000, height: 1000 }, rect: { x: 0, y: 0, width: 1000, height: 1000 } } };
    const sceneSwingOnly = { id: "s2", walls: [swingDoorWall], dimensions: sceneWithVert.dimensions };
    const level1 = { id: "lvl1", edges: new Map() };

    assert.equal(hasShowstopperVerticalSightDoor(sceneWithVert, level1, 1), true, "detects ascend sight door when showstopper doorLighting is enabled");
    assert.equal(hasShowstopperVerticalSightDoor(sceneSwingOnly, level1, 2), false, "ignores non-vertical swing doors");

    const fakePoly = {
      origin: { x: 100, y: 100, elevation: 0 },
      scene: sceneWithVert,
      level: level1,
      config: { type: "sight", source: { object: { id: "tok1" } } }
    };
    assert.equal(buildSyncSweepCacheKey(fakePoly, 1), null, "sync sweep cache must be disabled while vertical sight door is present");

    // When doorLighting is disabled, sync cache resumes normally
    dlEnabled = false;
    assert.equal(hasShowstopperVerticalSightDoor(sceneWithVert, level1, 3), false);
    assert.ok(buildSyncSweepCacheKey(fakePoly, 3), "sync sweep cache works when showstopper doorLighting is disabled");
  } finally {
    invalidateVisionWorkerState();
    globalThis.game = prevGame;
    globalThis.foundry = prevFoundry;
  }
});

test("HIGH compat (multiple-rings): patchSharedVideoTokenPool excludes ring video sources when multiple-rings is active and guards VideoHelper#stop", async () => {
  const { patchSharedVideoTokenPool, _resetVideoPoolForTests } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevGame = globalThis.game;
  const prevCanvas = globalThis.canvas;
  const prevFoundry = globalThis.foundry;
  const prevPixi = globalThis.PIXI;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevVid = PERF_CONFIG.perfVideoCulling;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetVideoPoolForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfVideoCulling = true;

    const baseVideoEl = { tagName: "VIDEO", duration: 2, src: "hero.webm", getAttribute: () => "hero.webm" };
    let cloneCalls = 0;
    let stopCalls = 0;
    class FakeBaseTexture {
      constructor(vid) { this.resource = { source: vid }; this.destroyed = false; }
      destroy() { this.destroyed = true; }
    }
    class FakeTexture {
      constructor(base) { this.baseTexture = base; }
      destroy(destroyBase) { if (destroyBase) this.baseTexture?.destroy?.(); }
    }
    globalThis.PIXI = { Texture: FakeTexture };

    class FakeToken {
      constructor(doc) { this.document = doc; this.destroyed = false; }
      async _draw() {
        this.texture = await videoHelper.cloneTexture(baseVideoEl);
      }
    }
    class FakeTile { async _draw() {} }
    class FakeVideoHelper {
      async cloneTexture() {
        cloneCalls++;
        const v = { tagName: "VIDEO", duration: 2, src: "hero.webm", pause() {}, load() {}, play() { return Promise.resolve(); } };
        return new FakeTexture(new FakeBaseTexture(v));
      }
      async play() {}
      stop() { stopCalls++; }
    }
    const videoHelper = new FakeVideoHelper();

    globalThis.foundry = {
      canvas: {
        placeables: { Token: FakeToken, Tile: FakeTile },
        getTexture: (src) => (src === "hero.webm" ? { baseTexture: { resource: { source: baseVideoEl } } } : null)
      },
      helpers: { media: { VideoHelper: FakeVideoHelper } }
    };

    // 1. With multiple-rings active and a ring-enabled token using hero.webm, cloneTexture must NOT share pool entry
    const ringTok = new FakeToken({
      texture: { src: "portrait.webp" },
      ring: { enabled: true, subject: { texture: "portrait.webp" } },
      flags: { "multiple-rings": { subjectVideo: "hero.webm" } }
    });
    const plainTok = new FakeToken({ texture: { src: "hero.webm" }, ring: { enabled: false } });
    globalThis.game = { modules: new Map([["multiple-rings", { active: true }]]) };
    globalThis.canvas = { tokens: { placeables: [ringTok, plainTok] } };

    assert.equal(patchSharedVideoTokenPool(), true);
    await plainTok._draw();
    const mrClone = await videoHelper.cloneTexture(baseVideoEl);
    assert.equal(cloneCalls, 2, "multiple-rings active source must receive dedicated unpooled clone");
    assert.notEqual(plainTok.texture.baseTexture, mrClone.baseTexture, "pool baseTexture must not be shared with multiple-rings");

    // 2. Without multiple-rings, two plain tokens share one pool BaseTexture, and VideoHelper#stop must not stop shared video while >1 holders live
    _resetVideoPoolForTests();
    cloneCalls = 0;
    stopCalls = 0;
    globalThis.game = { modules: new Map() };
    const tA = new FakeToken({ texture: { src: "hero.webm" }, ring: { enabled: false } });
    const tB = new FakeToken({ texture: { src: "hero.webm" }, ring: { enabled: false } });
    globalThis.canvas = { tokens: { placeables: [tA, tB] } };
    assert.equal(patchSharedVideoTokenPool(), true);
    await Promise.all([tA._draw(), tB._draw()]);
    assert.equal(cloneCalls, 1, "two plain tokens share one pooled video decoder");
    assert.equal(tA.texture.baseTexture, tB.texture.baseTexture);
    videoHelper.stop(tA.texture.baseTexture.resource.source);
    assert.equal(stopCalls, 0, "VideoHelper#stop must not stop shared pool video while multiple holders are alive");
  } finally {
    _resetVideoPoolForTests();
    _resetWrapperRegistryForTests();
    globalThis.game = prevGame;
    globalThis.canvas = prevCanvas;
    globalThis.foundry = prevFoundry;
    globalThis.PIXI = prevPixi;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfVideoCulling = prevVid;
  }
});

test("MEDIUM: perf-chat preserves [hidden] on anchorId updates, defers revealed messages older than anchorId, and respects polyglot batchSize", async () => {
  const { ChatLogLimiterState } = await import("../scripts/perf-chat.mjs");
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;

  try {
    const makeEl = (id) => {
      const el = {
        dataset: { messageId: id },
        hidden: false,
        isConnected: true,
        classList: { contains: () => false },
        toggleAttribute(name, force) { if (name === "hidden") this.hidden = Boolean(force); },
        removeAttribute(name) { if (name === "hidden") this.hidden = false; },
        remove() {
          const idx = log.children.indexOf(this);
          if (idx >= 0) log.children.splice(idx, 1);
          this.isConnected = false;
        },
        after(...nodes) {
          const idx = log.children.indexOf(this);
          if (idx >= 0) log.children.splice(idx + 1, 0, ...nodes);
        },
        before(...nodes) {
          const idx = log.children.indexOf(this);
          if (idx >= 0) log.children.splice(idx, 0, ...nodes);
        }
      };
      return el;
    };

    const messages = [
      { id: "m0", visible: false, logged: false },
      { id: "m1", visible: true, logged: true },
      { id: "m2", visible: true, logged: true },
      { id: "m3", visible: true, logged: true },
      { id: "m4", visible: true, logged: true },
      { id: "m5", visible: true, logged: true },
      { id: "m6", visible: true, logged: true },
      { id: "m7", visible: true, logged: true }
    ];
    const msgMap = new Map(messages.map((m) => [m.id, m]));
    msgMap.contents = messages;

    const log = {
      children: messages.filter((m) => m.visible).map((m) => makeEl(m.id)),
      prepend(...nodes) { this.children.unshift(...nodes); }
    };
    const scroller = { querySelector: (sel) => (sel === ".chat-log" ? log : null) };
    const app = {
      rendered: true,
      isAtBottom: true,
      isPopout: false,
      constructor: { renderMessage: async (msg) => makeEl(msg.id) }
    };

    const st = new ChatLogLimiterState(app, scroller, () => ({ enabled: true, keepMessages: 5, loadOnScroll: false }), {
      getMessages: () => msgMap,
      onUnloaded: () => {},
      onRestored: () => {}
    });

    assert.equal(st.trim(), 1, "trims m2 into unloaded while keeping m1 as hidden anchor and m3..m7 visible");
    assert.equal(st.anchorId, "m1");
    assert.deepEqual(st.unloaded, ["m2"]);
    assert.equal(log.children[0].hidden, true, "anchor m1 is hidden");

    // 1. Updating hidden anchor m1 replaces its <li> without [hidden] in vanilla -> Boundless must re-apply [hidden]
    await st.handleUpdateMessage(async (msg) => {
      const idx = log.children.findIndex((el) => el.dataset.messageId === msg.id);
      log.children[idx] = makeEl(msg.id); // fresh <li> has hidden === false
    }, msgMap.get("m1"), {});
    assert.equal(log.children[0].dataset.messageId, "m1");
    assert.equal(log.children[0].hidden, true, "updated anchorId must remain [hidden] while unloaded.length > 0");

    // 2. Revealing old whisper m0 (older than anchorId m1) while unloaded.length > 0 must NOT call wrapped()
    let wrappedCalled = 0;
    msgMap.get("m0").visible = true;
    await st.handleUpdateMessage(async () => { wrappedCalled++; }, msgMap.get("m0"), {});
    assert.equal(wrappedCalled, 0, "revealed message older than hidden anchor must not fall through to wrapped()");
    assert.deepEqual(log.children.map((e) => e.dataset.messageId), ["m1", "m3", "m4", "m5", "m6", "m7"]);

    // Restoring all unloaded reveals anchor m1 AND mounts adjacent older m0 strictly before m1
    await st.restore(10);
    assert.equal(st.anchorId, "m0");
    assert.equal(log.children[0].hidden, false);
    assert.deepEqual(log.children.map((e) => e.dataset.messageId), ["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7"]);

    // 3. Polyglot compat: keepMessages clamps up to CONFIG.ChatMessage.batchSize when polyglot is active
    globalThis.game = { modules: new Map([["polyglot", { active: true }]]) };
    globalThis.CONFIG = { ChatMessage: { batchSize: 10 } };
    assert.equal(st.trim(), 0, "polyglot active with batchSize=10 must not trim 8 messages below batchSize");
  } finally {
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
  }
});

test("MEDIUM: patchControlVisionCoalesce synchronously updates released token in _onRelease and checks full vision params in isUnchangedActiveVisionSource", async () => {
  const { patchControlVisionCoalesce, isUnchangedActiveVisionSource } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    class FakeToken {
      constructor(id, controlled) {
        this.id = id;
        this.controlled = controlled;
        this.destroyed = false;
        this.isPreview = false;
        this.sightRange = 300;
        this.lightPerceptionRange = Infinity;
        this.externalRadius = 50;
        this.document = {
          level: "lvl1",
          elevation: 0,
          rotation: 0,
          sight: { visionMode: "basic", angle: 360, contrast: 0, saturation: 0, brightness: 0, attenuation: 0.1, color: null }
        };
        this.vision = {
          active: controlled,
          attached: true,
          object: this,
          level: { id: "lvl1" },
          x: 100,
          y: 100,
          elevation: 0,
          visionMode: { id: "basic" },
          blinded: { blind: false, burrow: false },
          data: {
            level: "lvl1", rotation: 0, radius: 300, lightRadius: Infinity, externalRadius: 50,
            visionMode: "basic", angle: 360, contrast: 0, saturation: 0, brightness: 0, attenuation: 0.1, color: null, preview: false, disabled: false
          }
        };
      }
      getCenterPoint() { return { x: 100, y: 100 }; }
      _getVisionBlindedStates() { return { blind: this._isBlinded === true, burrow: false }; }
      _isVisionSource() { return this.controlled; }
      initializeVisionSource() {
        this.vision.active = this._isVisionSource();
      }
      _onControl() {
        this.controlled = true;
        for (const t of this.layer.placeables) t.initializeVisionSource();
      }
      _onRelease() {
        this.controlled = false;
        for (const t of this.layer.placeables) t.initializeVisionSource();
      }
    }

    globalThis.CONFIG = { Token: { objectClass: FakeToken } };
    globalThis.foundry = { canvas: { placeables: { Token: FakeToken } } };
    assert.equal(patchControlVisionCoalesce(), true);

    const tokA = new FakeToken("a", true);
    const tokB = new FakeToken("b", false);
    const layer = { placeables: [tokA, tokB] };
    tokA.layer = layer;
    tokB.layer = layer;

    // isUnchangedActiveVisionSource checks sightRange, blinded, brightness, and color
    assert.equal(isUnchangedActiveVisionSource(tokA), true);
    tokA.sightRange = 600;
    assert.equal(isUnchangedActiveVisionSource(tokA), false, "detects sightRange change");
    tokA.sightRange = 300;
    tokA._isBlinded = true;
    assert.equal(isUnchangedActiveVisionSource(tokA), false, "detects blinded status change");
    tokA._isBlinded = false;
    tokA.document.sight.brightness = 0.5;
    assert.equal(isUnchangedActiveVisionSource(tokA), false, "detects sight.brightness change");
    tokA.document.sight.brightness = 0;
    assert.equal(isUnchangedActiveVisionSource(tokA), true);

    // Releasing tokA must synchronously deactivate tokA.vision before returning from _onRelease
    tokA._onRelease();
    assert.equal(tokA.vision.active, false, "released token vision must be deactivated synchronously in _onRelease");
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("MEDIUM: perf-sheets filterRenderParts honors actorHasCondEffs on active tabs, handles 0 -> >0 HP, avoids Gridventory double render, and rebinds detached item-list-controls", async () => {
  const { createLazyHiddenTabsController, patchActorSheetLazyHiddenTabs } = await import("../scripts/perf-sheets.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevGame = globalThis.game;
  const prevDnd5e = globalThis.dnd5e;
  const prevDoc = globalThis.document;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevMerge = PERF_CONFIG.perfSheetRenderMerge;

  try {
    const makeSection = (partId, { active = false, gvGrid = false } = {}) => {
      const classes = new Set(["tab"]);
      if (active) classes.add("active");
      if (gvGrid) classes.add("gv-mode-grid");
      return {
        style: { display: "" },
        classList: { contains: (c) => classes.has(c) },
        querySelectorAll: () => []
      };
    };

    const ctrl = createLazyHiddenTabsController({ isEnabled: () => true, onDeferred: () => {} });

    // 1. actorHasCondEffs must NOT skip active features/inventory/spells on HP change
    const condSections = {
      features: makeSection("features", { active: true }),
      inventory: makeSection("inventory"),
      effects: makeSection("effects")
    };
    const condSheet = {
      rendered: true,
      tabGroups: { primary: "features" },
      constructor: { TABS: [{ tab: "features" }, { tab: "inventory" }, { tab: "effects" }] },
      actor: {
        system: { attributes: { hp: { value: 15 } } },
        allApplicableEffects: () => [{ disabled: false, system: { conditions: { some: (fn) => fn({ k: "attributes.hp.pct", o: "lte" }) } } }]
      },
      element: {
        classList: { contains: () => false },
        querySelector: (sel) => {
          const m = sel.match(/data-application-part="([^"]+)"/);
          return m ? condSections[m[1]] : null;
        }
      }
    };
    const opts1 = { parts: ["header", "features", "inventory", "effects"], renderData: { system: { attributes: { hp: { value: 15 } } } } };
    ctrl.filterRenderParts(condSheet, opts1, false);
    assert.ok(opts1.parts.includes("features"), "active features tab must NOT be skipped when actorHasCondEffs is true");
    assert.equal(ctrl.hasDirtyTab(condSheet, "inventory"), true, "hidden inventory tab must be marked dirty when actorHasCondEffs is true");
    assert.equal(ctrl.hasDirtyTab(condSheet, "effects"), true, "hidden effects tab must be marked dirty when actorHasCondEffs is true");

    // 2. Healing 0 -> 5 HP must NOT skip active effects tab
    const healSections = { effects: makeSection("effects", { active: true }) };
    const healSheet = {
      rendered: true,
      tabGroups: { primary: "effects" },
      constructor: { TABS: [{ tab: "effects" }] },
      actor: { system: { attributes: { hp: { value: 0 } } }, allApplicableEffects: () => [] },
      element: {
        classList: { contains: () => false },
        querySelector: (sel) => (sel.includes('"effects"') ? healSections.effects : null)
      }
    };
    // First update at 0 HP records prevHpPositive === false
    ctrl.filterRenderParts(healSheet, { parts: ["effects"], renderData: { system: { attributes: { hp: { value: 0 } } } } }, false);
    // Now heal 0 -> 5 HP
    healSheet.actor.system.attributes.hp.value = 5;
    const optsHeal = { parts: ["effects"], renderData: { system: { attributes: { hp: { value: 5 } } } } };
    ctrl.filterRenderParts(healSheet, optsHeal, false);
    assert.ok(optsHeal.parts.includes("effects"), "0 -> >0 HP healing transition must render effects tab");

    // 3. Gridventory compat: gv-mode-grid inventory skips display:none hide and avoids duplicate sheet.render
    globalThis.game = { modules: new Map([["gridventory", { active: true }]]) };
    const gvInvSec = makeSection("inventory", { active: false, gvGrid: true });
    let renderCalls = 0;
    const gvSheet = {
      rendered: true,
      minimized: false,
      tabGroups: { primary: "features" },
      constructor: { TABS: [{ tab: "features" }, { tab: "inventory" }] },
      actor: { system: { attributes: { hp: { value: 20 } } }, allApplicableEffects: () => [] },
      element: {
        classList: { contains: () => false },
        querySelector: (sel) => (sel.includes('"inventory"') ? gvInvSec : makeSection("features", { active: true }))
      },
      render() { renderCalls++; }
    };
    ctrl.filterRenderParts(gvSheet, { parts: ["features", "inventory"], renderData: { system: { details: { level: 5 } } } }, false);
    assert.equal(ctrl.hasDirtyTab(gvSheet, "inventory"), true);
    assert.equal(ctrl.beginDirtyTabHide(gvSheet, "inventory"), null, "gv-mode-grid inventory must not be hidden via display:none");
    assert.equal(ctrl.onTabChanged(gvSheet, "inventory", "primary"), false, "gv-mode-grid inventory must not trigger redundant sheet.render");
    assert.equal(renderCalls, 0);

    // 4. Detached <item-list-controls> rebind after morphLargeTabReplace
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfSheetRenderMerge = true;
    let replacedWithEl = null;
    const detachedIlc = {
      tagName: "ITEM-LIST-CONTROLS",
      list: { isConnected: false },
      attributes: [{ name: "for", value: "spells" }, { name: "label", value: "Search" }],
      replaceWith(el) { replacedWithEl = el; }
    };
    const createdAttrs = {};
    const fakeFreshEl = { tagName: "ITEM-LIST-CONTROLS", setAttribute(k, v) { createdAttrs[k] = v; } };
    globalThis.document = { createElement: (tag) => (tag === "item-list-controls" ? fakeFreshEl : {}) };
    const priorTab = {
      tagName: "SECTION",
      style: { display: "" },
      classList: { contains: (c) => c === "tab" || c === "active", add() {} },
      attributes: [],
      childNodes: [],
      ownerDocument: globalThis.document,
      querySelectorAll(sel) {
        if (sel === "li.item") return new Array(20).fill({});
        if (sel === "item-list-controls") return [detachedIlc];
        return [];
      },
      setAttribute() {},
      removeAttribute() {}
    };
    const newTab = { tagName: "SECTION", attributes: [], childNodes: [], querySelectorAll: () => [] };
    class FakeBaseActorSheet {
      _configureRenderOptions() {}
      changeTab() {}
      _replaceHTML() {}
    }
    globalThis.dnd5e = { applications: { actor: { BaseActorSheet: FakeBaseActorSheet } } };
    patchActorSheetLazyHiddenTabs();
    const sheet = new FakeBaseActorSheet();
    sheet.tabGroups = { primary: "spells" };
    sheet.element = { classList: { contains: () => false } };
    sheet._replaceHTML({ spells: newTab }, { querySelector: () => priorTab }, { isFirstRender: false });
    assert.equal(replacedWithEl, fakeFreshEl, "detached <item-list-controls> must be replaced with fresh element so connectedCallback rebinds");
    assert.deepEqual(createdAttrs, { for: "spells", label: "Search" });
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.game = prevGame;
    globalThis.dnd5e = prevDnd5e;
    globalThis.document = prevDoc;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfSheetRenderMerge = prevMerge;
  }
});

test("MEDIUM: perf-auto DepthMask tracks DoorMesh#refresh, _elevationDirty, video tiles, burn-living-map, and culling preserves burn-living-map + empyrea-api roofFogReveal", async () => {
  const {
    syncStandardDepthMaskOnDemand,
    patchDoorMeshDepthMaskAutoRender,
    updateStandardSceneCulling,
    restoreAllStandardCulling
  } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevAuto = PERF_CONFIG.perfAutoCulling;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfAutoCulling = true;

    class FakeDoorMesh {
      async animate() {}
      refresh() {}
    }
    class FakeDepthMask {
      constructor() {
        this.autoRender = true;
        this.renderDirty = false;
        this._elevationDirty = false;
        this.destroyed = false;
      }
      _update() { this._elevationDirty = false; }
    }
    globalThis.foundry = {
      canvas: {
        containers: { DoorMesh: FakeDoorMesh },
        layers: { CanvasDepthMask: FakeDepthMask }
      }
    };

    const dm = new FakeDepthMask();
    globalThis.game = { modules: new Map([["burn-living-map", { active: true }], ["empyrea-api", { active: true }]]) };
    globalThis.canvas = {
      ready: true,
      scene: { id: "s1", flags: {} },
      stage: {
        pivot: { x: 500, y: 500 },
        scale: { x: 1, y: 1 },
        worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 }
      },
      app: { renderer: { screen: { width: 1000, height: 800 } } },
      masks: { depth: dm },
      tiles: { placeables: [] },
      drawings: { placeables: [] },
      tokens: { placeables: [] },
      lighting: { placeables: [] },
      sounds: { placeables: [] },
      notes: { placeables: [] },
      walls: { placeables: [] },
      controls: { doors: { children: [] } },
      effects: { lightSources: [], darknessSources: [] }
    };

    assert.equal(patchDoorMeshDepthMaskAutoRender(), true);
    assert.equal(syncStandardDepthMaskOnDemand(), true);
    assert.equal(dm.autoRender, false);

    // 1. DoorMesh#refresh (Showstopper door-peek) marks depth mask dirty
    dm.renderDirty = false;
    new FakeDoorMesh().refresh();
    assert.equal(dm.renderDirty, true, "DoorMesh#refresh must mark depth mask renderDirty");

    // 2. CanvasDepthMask#_update with _elevationDirty marks renderDirty
    dm.renderDirty = false;
    dm._elevationDirty = true;
    dm._update();
    assert.equal(dm.renderDirty, true, "CanvasDepthMask#_update with _elevationDirty must set renderDirty");

    // 3. Video tile with restrictions.light restores autoRender = true
    globalThis.canvas.tiles.placeables = [{
      id: "vid1",
      document: { hidden: false, restrictions: { light: true, weather: false }, flags: {} },
      mesh: { isVideo: true, destroyed: false, renderable: true }
    }];
    assert.equal(syncStandardDepthMaskOnDemand(), false, "animated video depth tile must keep depth.autoRender enabled");
    assert.equal(dm.autoRender, true);

    // 4. Standard culling skips offscreen burn-living-map animated tiles AND empyrea-api roofFogReveal tiles (even without occlusion.modes)
    const makeOffscreenTile = (id, flags = {}) => ({
      id,
      controlled: false,
      hover: false,
      isPreview: false,
      renderable: true,
      document: { x: 9000, y: 9000, width: 100, height: 100, hidden: false, restrictions: {}, occlusion: { modes: new Set() }, flags },
      mesh: { destroyed: false, renderable: true, canvasBounds: { x: 9000, y: 9000, width: 100, height: 100 } }
    });
    const blmTile = makeOffscreenTile("blm1", { "burn-living-map": { motion: { speed: 1 } } });
    const roofTile = makeOffscreenTile("roof1", { "empyrea-api": { roofFogReveal: true } });
    const plainOffscreen = makeOffscreenTile("plain0");
    const fillers = Array.from({ length: 10 }, (_, i) => makeOffscreenTile(`f${i}`));
    globalThis.canvas.tiles.placeables = [blmTile, roofTile, plainOffscreen, ...fillers];

    updateStandardSceneCulling();
    assert.equal(blmTile.mesh._blStdCulled, undefined, "burn-living-map ticker tile must not be culled");
    assert.equal(roofTile.mesh._blStdCulled, undefined, "empyrea-api roofFogReveal tile without occlusion.modes must not be culled");
    assert.equal(plainOffscreen.mesh._blStdCulled, true, "ordinary offscreen tile is still culled");

    restoreAllStandardCulling();
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfAutoCulling = prevAuto;
  }
});

test("MEDIUM-LOW & LOW: enrichHTML bypasses @MidiTokenName, collectBroadPhaseRanges maps null range to Infinity, and ephemeralTokenPrepLazyGuard runs applyActiveEffects('initial')", async () => {
  const {
    collectBroadPhaseRanges,
    patchInactiveTokenResetGuard,
    patchActorDeltaSinglePrepare,
    patchGeometryAndEnrichCaches,
    resetCpuCaches
  } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevCanvas = globalThis.canvas;
  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  const prevEnr = PERF_CONFIG.perfEnrichCache;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    resetCpuCaches();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    PERF_CONFIG.perfEnrichCache = true;

    // 1. collectBroadPhaseRanges: range === null -> Infinity
    globalThis.canvas = {
      environment: { globalLightSource: { active: false } },
      effects: {
        visionSources: [{ active: true, x: 0, y: 0, radius: 100, object: { document: { detectionModes: [{ id: "lightPerception", enabled: true, range: null }] } } }],
        lightSources: [{ active: true, x: 500, y: 500, radius: 200, data: { vision: false } }]
      }
    };
    const bpLight = collectBroadPhaseRanges();
    assert.equal(bpLight.lights.length, 1, "lightPerception range:null must be treated as Infinity and include scene lights");

    globalThis.canvas.effects.visionSources[0].object.document.detectionModes = [{ id: "seeAll", enabled: true, range: null }];
    assert.equal(collectBroadPhaseRanges(), null, "unbounded non-light detection mode with range:null must disable broad-phase culling");

    // 2. TextEditor.enrichHTML bypasses @MidiTokenName & [[lookup ...]] while caching @UUID
    let enrichCalls = 0;
    class FakeTE {
      static async enrichHTML(content) { enrichCalls++; return `${content}#${enrichCalls}`; }
    }
    globalThis.foundry = {
      applications: { ux: { TextEditor: { implementation: FakeTE } } }
    };
    patchGeometryAndEnrichCaches();
    const u1 = await FakeTE.enrichHTML("@UUID[Actor.a1]{Hero}", {});
    const u2 = await FakeTE.enrichHTML("@UUID[Actor.a1]{Hero}", {});
    assert.equal(u1, u2, "@UUID links stay cached");
    const m1 = await FakeTE.enrichHTML("@MidiTokenName[tok1]", {});
    const m2 = await FakeTE.enrichHTML("@MidiTokenName[tok1]", {});
    assert.notEqual(m1, m2, "@MidiTokenName must bypass _enrichCache");
    const l1 = await FakeTE.enrichHTML("HP [[lookup @attributes.hp.value]]", {});
    const l2 = await FakeTE.enrichHTML("HP [[lookup @attributes.hp.value]]", {});
    assert.notEqual(l1, l2, "[[lookup ...]] must bypass _enrichCache");

    // 3. ephemeralTokenPrepLazyGuard invokes applyActiveEffects("initial") (tokenSizeSync) without materializing ActorDelta
    _resetWrapperRegistryForTests();
    let deltaMaterialized = false;
    class FakeActorDelta {
      constructor() { this._source = {}; }
      updateSource() {}
      updateSyntheticActor() {}
      apply() { deltaMaterialized = true; }
      _createSyntheticActor() {}
    }
    class FakeActor { prepareData() {} }
    class FakeTokenDoc {
      constructor(baseActor) {
        this.id = null;
        this.isLinked = false;
        this.baseActor = baseActor;
        this.parent = { documentName: "Scene" };
        this._source = { delta: {} };
        this.width = 1;
        this.height = 1;
        Object.defineProperty(this, "delta", {
          configurable: true,
          get: () => {
            deltaMaterialized = true;
            return new FakeActorDelta();
          }
        });
      }
      get isLazyDelta() { return Boolean(Object.getOwnPropertyDescriptor(this, "delta")?.get); }
      get actor() { return this.delta.syntheticActor; }
      reset() {}
      _onUpdateBaseActor() {}
      prepareData() {
        if (this.isLazyDelta && this.actor) return;
      }
      applyActiveEffects(phase) {
        if (phase === "initial" && this.actor?.tokenActiveEffectChanges?.initial) {
          for (const ch of this.actor.tokenActiveEffectChanges.initial) this[ch.key] = ch.value;
        }
      }
    }
    globalThis.CONFIG = {
      Actor: { documentClass: FakeActor },
      ActorDelta: { documentClass: FakeActorDelta },
      Token: { documentClass: FakeTokenDoc }
    };
    globalThis.foundry = { documents: { Actor: FakeActor, ActorDelta: FakeActorDelta, TokenDocument: FakeTokenDoc } };
    patchInactiveTokenResetGuard();
    patchActorDeltaSinglePrepare();

    const largeBaseActor = { tokenActiveEffectChanges: { initial: [{ key: "width", value: 2 }, { key: "height", value: 2 }] } };
    const td = new FakeTokenDoc(largeBaseActor);
    td.prepareData();
    assert.equal(deltaMaterialized, false, "ActorDelta must NOT be materialized");
    assert.equal(td.width, 2, "tokenSizeSync initial effect applied to ephemeral token width");
    assert.equal(td.height, 2, "tokenSizeSync initial effect applied to ephemeral token height");
  } finally {
    resetCpuCaches();
    _resetWrapperRegistryForTests();
    globalThis.canvas = prevCanvas;
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
    PERF_CONFIG.perfEnrichCache = prevEnr;
  }
});

test("LOW: ChunkedFogManager honors vision/light priority over magical darkness and eliminates 1px chunk boundary seam in isPointExplored", async () => {
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");
  const CHUNK_WORLD_PX = 5000;
  const CHUNK_TEX_PX = 256;
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevConst = globalThis.CONST;
  const prevClipper = globalThis.ClipperLib;
  const prevPixi = globalThis.PIXI;

  try {
    globalThis.game = { user: { isGM: true } };
    globalThis.CONST = { CLIPPER_SCALING_FACTOR: 100 };

    // 1. Cross-chunk boundary 3x3 check in isPointExplored (no 1px seam at chunk edge)
    globalThis.canvas = { scene: { tokenVision: true, fog: { exploration: true } } };
    const fm = new ChunkedFogManager();
    fm.enabled = true;
    const alpha00 = new Uint8Array(CHUNK_TEX_PX * CHUNK_TEX_PX);
    // Explore the rightmost pixel column of chunk (0, 0) at row 10
    alpha00[10 * CHUNK_TEX_PX + (CHUNK_TEX_PX - 1)] = 255;
    fm.chunks.set("0_0", { cx: 0, cy: 0, _alphaCache: alpha00, _alphaDirty: false });
    // Chunk (1, 0) does NOT exist yet, but point right on the left edge of chunk (1, 0) is within 1 texel of explored (0, 0)
    const worldPerTex = CHUNK_WORLD_PX / CHUNK_TEX_PX;
    assert.equal(
      fm.isPointExplored({ x: CHUNK_WORLD_PX + 0.1, y: 10 * worldPerTex + 0.1 }),
      true,
      "point on boundary of uncreated chunk (1,0) must see explored pixel at right edge of chunk (0,0)"
    );
    assert.equal(
      fm.isPointExplored({ x: CHUNK_WORLD_PX + worldPerTex * 3, y: 10 * worldPerTex + 0.1 }),
      false,
      "point 3 texels inside uncreated chunk remains unexplored"
    );

    // 2. subtractDarknessMasks priority check (Devil's Sight / Daylight penetrate lower-priority Darkness)
    let clipperDiffCalled = 0;
    globalThis.ClipperLib = {
      PolyType: { ptSubject: 0, ptClip: 1 },
      ClipType: { ctDifference: 2 },
      PolyFillType: { pftNonZero: 1 },
      Paths: Array,
      Clipper: class {
        AddPath() {}
        Execute(_op, sol) {
          clipperDiffCalled++;
          // Simulate complete subtraction by darkness (empty solution)
          sol.length = 0;
        }
      }
    };
    globalThis.PIXI = { Polygon: { fromClipperPoints: () => null } };
    const squarePoly = {
      points: [0, 0, 200, 0, 200, 200, 0, 200],
      bounds: { left: 0, right: 200, top: 0, bottom: 200 },
      toClipperPoints: () => [{ X: 0, Y: 0 }, { X: 20000, Y: 0 }, { X: 20000, Y: 20000 }, { X: 0, Y: 20000 }]
    };

    const applied = [];
    fm._applyPolygons = (polys) => { applied.push(...polys); };
    fm.container = {};
    fm.levelId = "lvl1";

    // Case A: normal vision (priority 0) + global light (priority 0) vs Darkness (priority 0) -> subtracted!
    globalThis.canvas = {
      scene: { tokenVision: true, fog: { exploration: true } },
      environment: { globalLightSource: { active: true, data: { priority: 0 } }, darknessLevel: 0 },
      effects: {
        visionSources: [{ active: true, sourceId: "vLow", level: { id: "lvl1" }, data: { radius: 0, priority: 0 }, lightRadius: 1, light: squarePoly }],
        lightSources: [],
        darknessSources: [{ active: true, level: { id: "lvl1" }, data: { priority: 0 }, shape: squarePoly }]
      }
    };
    fm.revealFromActiveVision({ broadcast: false, emitExplored: false });
    assert.equal(clipperDiffCalled, 1, "priority 0 darkness subtracts priority 0 vision/light");
    assert.equal(applied.length, 0, "subtracted darkness reveals no fog");

    // Case B: Devil's Sight / Truesight (priority 10) vs Darkness (priority 0) -> penetrates darkness!
    clipperDiffCalled = 0;
    applied.length = 0;
    fm._lastPolySigs.clear();
    globalThis.canvas.effects.visionSources = [
      { active: true, sourceId: "vHigh", level: { id: "lvl1" }, data: { radius: 0, priority: 10 }, lightRadius: 1, light: squarePoly }
    ];
    fm.revealFromActiveVision({ broadcast: false, emitExplored: false });
    assert.equal(clipperDiffCalled, 0, "higher-priority vision (10) must not be subtracted by lower-priority darkness (0)");
    assert.equal(applied.length, 1, "higher-priority vision reveals fog through lower-priority darkness");

    // Case C: Daylight / Sunbeam point light (priority 10) vs Darkness (priority 0) with normal vision (priority 0) -> light penetrates darkness!
    clipperDiffCalled = 0;
    applied.length = 0;
    fm._lastPolySigs.clear();
    const intersectingPoly = {
      ...squarePoly,
      intersectPolygon: () => squarePoly
    };
    globalThis.canvas.environment.globalLightSource = { active: false };
    globalThis.canvas.effects.visionSources = [
      { active: true, sourceId: "vNorm", level: { id: "lvl1" }, data: { radius: 0, priority: 0 }, lightRadius: 1, light: intersectingPoly }
    ];
    globalThis.canvas.effects.lightSources = [
      { active: true, sourceId: "daylight", level: { id: "lvl1" }, data: { priority: 10, vision: false }, shape: squarePoly }
    ];
    fm.revealFromActiveVision({ broadcast: false, emitExplored: false });
    assert.equal(clipperDiffCalled, 0, "higher-priority light (10) must not be subtracted by lower-priority darkness (0)");
    assert.equal(applied.length, 1, "higher-priority light reveals fog through lower-priority darkness");
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.CONST = prevConst;
    globalThis.ClipperLib = prevClipper;
    globalThis.PIXI = prevPixi;
  }
});

test("Review Round 2 regressions: applyChange WRAPPER order, ephemeral initial-before-final, sync token deactivation, chat olderFlush races, Daylight under Global Light, multiple-rings scene.tokens, Gridventory onMaximize, DepthMask video path", async () => {
  const {
    patchActorAndRollMicroCaches,
    patchInactiveTokenResetGuard,
    patchActorDeltaSinglePrepare,
    patchControlVisionCoalesce,
    isUnchangedActiveVisionSource,
    resetCpuCaches
  } = await import("../scripts/perf-cpu.mjs");
  const { ChatLogLimiterState } = await import("../scripts/perf-chat.mjs");
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");
  const { syncStandardDepthMaskOnDemand, restoreStandardDepthMaskAutoRender } = await import("../scripts/perf-auto.mjs");
  const { patchSharedVideoTokenPool, _resetVideoPoolForTests } = await import("../scripts/perf-gpu.mjs");
  const { createLazyHiddenTabsController } = await import("../scripts/perf-sheets.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevConst = globalThis.CONST;
  const prevClipper = globalThis.ClipperLib;
  const prevPixi = globalThis.PIXI;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  const prevAuto = PERF_CONFIG.perfAutoCulling;
  const prevVid = PERF_CONFIG.perfVideoCulling;

  try {
    installSimpleLibWrapper();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    PERF_CONFIG.perfAutoCulling = true;
    PERF_CONFIG.perfVideoCulling = true;

    // 1. ActiveEffect.applyChange reading doc.getRollData() BEFORE mutating doc must still invalidate AFTER applyChange completes
    _resetWrapperRegistryForTests();
    resetCpuCaches();
    globalThis.game = { modules: new Map() };
    class FakeCollection extends Map {
      [Symbol.iterator]() { return this.values(); }
    }
    const fakeCol = new FakeCollection();
    fakeCol.set("a1", { id: "a1", label: "Attack" });
    class BaseActor1 {
      applyActiveEffects(phase) {
        if (phase === "final") {
          FakeAE1.applyChange(this, { key: "prof", value: 4 });
          // Must see prof === 4, not stale 2 cached during applyChange!
          const rd = this.getRollData();
          this.seenAfterApply = rd.attributes.prof;
          this.seenCollection = rd.activities;
        }
      }
      getRollData() { return { attributes: { prof: this.prof }, activities: fakeCol }; }
    }
    class FakeActor1 extends BaseActor1 {
      constructor() { super(); this.prof = 2; this.seenAfterApply = null; this.seenCollection = null; }
      applyActiveEffects(phase) { return super.applyActiveEffects(phase); }
    }
    class FakeAE1 {
      static applyChange(doc, ch) {
        // Formula evaluation reads getRollData() BEFORE writing the new value
        const before = doc.getRollData().attributes.prof;
        assert.equal(before, 2);
        doc[ch.key] = ch.value;
      }
    }
    globalThis.CONFIG = { Actor: { documentClass: FakeActor1 }, ActiveEffect: { documentClass: FakeAE1 } };
    globalThis.foundry = { documents: { Actor: BaseActor1, ActiveEffect: FakeAE1 } };
    patchActorAndRollMicroCaches();
    const a1 = new FakeActor1();
    a1.applyActiveEffects("final");
    assert.equal(a1.seenAfterApply, 4, "WRAPPER invalidates actorFinalRollDataCache AFTER applyChange mutates actor");
    assert.equal(a1.seenCollection, fakeCol, "cloneRollDataSafe must preserve Map subclasses like Foundry Collection without throwing");

    // 2. ephemeralTokenPrepLazyGuard applies 'initial' BEFORE prepareDerivedData and 'final'
    _resetWrapperRegistryForTests();
    const order = [];
    let deltaMat = false;
    class FakeAD2 {
      constructor() { this._source = {}; }
      updateSource() {}
      updateSyntheticActor() {}
      apply() { deltaMat = true; }
      _createSyntheticActor() {}
    }
    class FakeActor2 { prepareData() {} }
    class FakeTD2 {
      constructor(baseActor) {
        this.id = null;
        this.isLinked = false;
        this.baseActor = baseActor;
        this.parent = { documentName: "Scene" };
        this._source = { delta: {} };
        this.width = 1;
        Object.defineProperty(this, "delta", {
          configurable: true,
          get: () => { deltaMat = true; return new FakeAD2(); }
        });
      }
      get isLazyDelta() { return Boolean(Object.getOwnPropertyDescriptor(this, "delta")?.get); }
      get actor() { return this.delta.syntheticActor; }
      reset() {}
      _onUpdateBaseActor() {}
      prepareEmbeddedDocuments() {
        if (this.isLazyDelta) return;
        this.applyActiveEffects("initial");
      }
      prepareDerivedData() {
        order.push(`derived:${this.width}`);
      }
      prepareData() {
        if (this.isLazyDelta && this.actor) return;
        this.prepareEmbeddedDocuments();
        this.prepareDerivedData();
        this.applyActiveEffects("final");
      }
      applyActiveEffects(phase) {
        order.push(phase);
        const list = this.actor?.tokenActiveEffectChanges?.[phase] ?? [];
        for (const ch of list) this[ch.key] = ch.value;
      }
    }
    globalThis.CONFIG = {
      Actor: { documentClass: FakeActor2 },
      ActorDelta: { documentClass: FakeAD2 },
      Token: { documentClass: FakeTD2 }
    };
    globalThis.foundry = { documents: { Actor: FakeActor2, ActorDelta: FakeAD2, TokenDocument: FakeTD2 } };
    patchInactiveTokenResetGuard();
    patchActorDeltaSinglePrepare();
    const td2 = new FakeTD2({
      tokenActiveEffectChanges: {
        initial: [{ key: "width", value: 2 }],
        final: [{ key: "width", value: 3 }]
      }
    });
    td2.prepareData();
    assert.equal(deltaMat, false, "ActorDelta still never materialized");
    assert.deepEqual(order, ["initial", "derived:2", "final"], "initial runs before prepareDerivedData and final");
    assert.equal(td2.width, 3, "final effect must override initial effect, not be overwritten by late initial");

    // 3. patchControlVisionCoalesce synchronously deactivates non-target tokens that lost _isVisionSource()
    //    and isUnchangedActiveVisionSource matches Color object vs numeric color
    _resetWrapperRegistryForTests();
    class FakeToken3 {
      constructor(id, shouldSee) {
        this.id = id;
        this._see = shouldSee;
        this.vision = shouldSee ? { active: true, attached: true, object: this, x: 10, y: 10, elevation: 0, data: { color: 0xff0000 } } : null;
        this.document = { x: 10, y: 10, elevation: 0, sight: { color: { valueOf: () => 0xff0000, toString: () => "#ff0000" } }, getVisionOrigin: () => ({ x: 10, y: 10, elevation: 0 }) };
        this.layer = null;
      }
      _isVisionSource() { return this._see; }
      initializeVisionSource() {
        if (!this._isVisionSource()) {
          if (this.vision) this.vision.active = false;
          this.vision = null;
          return;
        }
        this.vision = { active: true, attached: true, object: this, x: 10, y: 10, elevation: 0, data: { color: 0xff0000 } };
      }
      _onControl() {
        for (const t of this.layer.placeables) t.initializeVisionSource();
      }
      _onRelease() {
        for (const t of this.layer.placeables) t.initializeVisionSource();
      }
    }
    globalThis.CONFIG = { Token: { objectClass: FakeToken3 } };
    globalThis.foundry = { canvas: { placeables: { Token: FakeToken3 } } };
    patchControlVisionCoalesce();
    const tokA = new FakeToken3("A", true);
    const tokB = new FakeToken3("B", false);
    const layer = { placeables: [tokA, tokB] };
    tokA.layer = layer;
    tokB.layer = layer;
    assert.equal(isUnchangedActiveVisionSource(tokA), true, "Color object valueOf() === numeric color");
    // Player clicks tokB -> tokA loses _isVisionSource(), tokB gains it
    tokA._see = false;
    tokB._see = true;
    tokB._onControl();
    assert.equal(tokA.vision, null, "tokA vision must be synchronously deactivated during tokB._onControl()");
    assert.equal(tokB.vision?.active, true, "tokB vision synchronously activated");

    // 4. perf-chat #flushOlderUnloadedIfReady guards in-flight older message against concurrent updateMessage & trim
    const makeLi = (id) => {
      const li = {
        dataset: { messageId: id },
        hidden: false,
        isConnected: true,
        classList: { contains: () => false },
        toggleAttribute(name, force) { if (name === "hidden") this.hidden = Boolean(force); },
        removeAttribute(name) { if (name === "hidden") this.hidden = false; },
        remove() {
          const i = log.children.indexOf(this);
          if (i >= 0) log.children.splice(i, 1);
          this.isConnected = false;
        },
        before(...els) {
          const i = log.children.indexOf(this);
          if (i >= 0) log.children.splice(i, 0, ...els);
        },
        after(...els) {
          const i = log.children.indexOf(this);
          if (i >= 0) log.children.splice(i + 1, 0, ...els);
        }
      };
      return li;
    };
    const log = {
      children: [],
      prepend(...els) { this.children.unshift(...els); }
    };
    const scroller = { querySelector: () => log };
    const msgs = [
      { id: "m0", visible: false, logged: false },
      { id: "m1", visible: true, logged: true },
      { id: "m2", visible: true, logged: true },
      { id: "m3", visible: true, logged: true },
      { id: "m4", visible: true, logged: true },
      { id: "m5", visible: true, logged: true },
      { id: "m6", visible: true, logged: true },
      { id: "m7", visible: true, logged: true }
    ];
    for (const m of msgs.slice(1)) log.children.push(makeLi(m.id));
    let releaseRenderM0 = null;
    const renderM0Started = new Promise((res) => {
      const app = {
        rendered: true,
        isAtBottom: true,
        isPopout: false,
        constructor: {
          renderMessage: async (msg) => {
            if (msg.id === "m0") {
              res();
              await new Promise((r) => { releaseRenderM0 = r; });
            }
            return makeLi(msg.id);
          }
        }
      };
      const st = new ChatLogLimiterState(app, scroller, () => ({ enabled: true, keepMessages: 5, loadOnScroll: false }), {
        getMessages: () => ({ contents: msgs, get: (id) => msgs.find((x) => x.id === id) }),
        onUnloaded: () => {},
        onRestored: () => {}
      });
      // Trim m2 (anchorId = m1, unloaded = [m2])
      assert.equal(st.trim(), 1);
      assert.equal(st.anchorId, "m1");
      assert.deepEqual(st.unloaded, ["m2"]);
      // Reveal m0 (older than anchor m1)
      msgs[0].visible = true;
      st.handleUpdateMessage(() => { throw new Error("should not call wrapped for older reveal"); }, msgs[0], {});
      // Delete m2 -> empties unloaded -> triggers async #flushOlderUnloadedIfReady() for m0
      const delProm = st.handleDeleteMessage(async () => {}, "m2", {});
      st._testDelProm = delProm;
      st._testApp = app;
      globalThis._blTestChatSt = st;
    });
    await renderM0Started;
    const chatSt = globalThis._blTestChatSt;
    delete globalThis._blTestChatSt;
    // While m0 is in-flight in #olderFlush: trim() must be blocked (returns 0), and concurrent updateMessage(m0) must wait!
    assert.equal(chatSt.trim(), 0, "trim() must not run while #olderFlush is in flight");
    let wrappedUpdateSawM0InDom = false;
    const updProm = chatSt.handleUpdateMessage(async (m) => {
      wrappedUpdateSawM0InDom = log.children.some((el) => el.dataset.messageId === m.id);
    }, msgs[0], {});
    releaseRenderM0();
    await Promise.all([chatSt._testDelProm, updProm]);
    assert.equal(wrappedUpdateSawM0InDom, true, "concurrent updateMessage(m0) waited for #olderFlush to mount m0");
    assert.equal(log.children[0].dataset.messageId, "m0", "m0 mounted cleanly before m1");
    assert.equal(log.children.filter((el) => el.dataset.messageId === "m0").length, 1, "no duplicate m0 in DOM");

    // 5. ChunkedFogManager: Daylight (priority 10) penetrates Darkness (priority 0) EVEN when Global Light is active
    globalThis.game = { user: { isGM: true } };
    globalThis.CONST = { CLIPPER_SCALING_FACTOR: 100 };
    globalThis.ClipperLib = {
      PolyType: { ptSubject: 0, ptClip: 1 },
      ClipType: { ctDifference: 2 },
      PolyFillType: { pftNonZero: 1 },
      Paths: Array,
      Clipper: class {
        AddPath() {}
        Execute(_op, sol) { sol.length = 0; }
      }
    };
    globalThis.PIXI = { Polygon: { fromClipperPoints: () => null } };
    const sqPoly = {
      points: [0, 0, 200, 0, 200, 200, 0, 200],
      bounds: { left: 0, right: 200, top: 0, bottom: 200 },
      toClipperPoints: () => [{ X: 0, Y: 0 }, { X: 20000, Y: 0 }, { X: 20000, Y: 20000 }, { X: 0, Y: 20000 }],
      intersectPolygon: () => sqPoly
    };
    const fm2 = new ChunkedFogManager();
    fm2.enabled = true;
    fm2.container = {};
    fm2.levelId = "lvl1";
    const applied2 = [];
    fm2._applyPolygons = (polys) => { applied2.push(...polys); };
    globalThis.canvas = {
      scene: { tokenVision: true, fog: { exploration: true } },
      environment: { globalLightSource: { active: true, data: { priority: 0 } }, darknessLevel: 0 },
      effects: {
        visionSources: [{ active: true, sourceId: "vNorm", level: { id: "lvl1" }, data: { radius: 0, priority: 0 }, lightRadius: 1, light: sqPoly }],
        lightSources: [{ active: true, sourceId: "daylight", level: { id: "lvl1" }, data: { priority: 10, vision: false }, shape: sqPoly }],
        darknessSources: [{ active: true, level: { id: "lvl1" }, data: { priority: 0 }, shape: sqPoly }]
      }
    };
    fm2.revealFromActiveVision({ broadcast: false, emitExplored: false });
    assert.equal(applied2.length, 1, "Daylight (priority 10) must penetrate Darkness (priority 0) even with active Global Light");

    // 6. perf-auto: hasAnimatedDepthTileOnScene detects .webm depth tile even before mesh.isVideo is ready
    const dm = { autoRender: true, renderDirty: false, destroyed: false };
    globalThis.game = { modules: new Map() };
    globalThis.canvas = {
      ready: true,
      scene: { id: "s1", flags: {} },
      masks: { depth: dm },
      tiles: { placeables: [{ document: { hidden: false, restrictions: { light: true }, texture: { src: "assets/waterfall.webm" } }, mesh: { isVideo: false } }] }
    };
    assert.equal(syncStandardDepthMaskOnDemand(), false, "unloaded .webm depth tile must keep depth.autoRender enabled");
    assert.equal(dm.autoRender, true);
    restoreStandardDepthMaskAutoRender();

    // 7. perf-gpu: isVideoSourceUsedByMultipleRings checks canvas.scene.tokens + URL match before placeables exist
    _resetWrapperRegistryForTests();
    _resetVideoPoolForTests();
    const baseVid = { tagName: "VIDEO", duration: 2, src: "http://localhost:4444/modules/tokens/goblin.webm", getAttribute: () => "modules/tokens/goblin.webm" };
    let cloneCalls = 0;
    class FakeTok7 {
      constructor(doc) { this.document = doc; this.destroyed = false; }
      async _draw() {
        this.texture = await globalThis.foundry.helpers.media.VideoHelper.prototype.cloneTexture(baseVid);
      }
    }
    class FakeTile7 { async _draw() {} }
    class FakeVH7 {
      async cloneTexture() { cloneCalls++; return { baseTexture: { destroyed: false, resource: { source: { tagName: "VIDEO" } }, destroy() {} }, destroy() {} }; }
      async play() {}
      stop() {}
    }
    globalThis.game = { modules: new Map([["multiple-rings", { active: true }]]) };
    globalThis.foundry = {
      canvas: { placeables: { Token: FakeTok7, Tile: FakeTile7 }, getTexture: (src) => (src === "modules/tokens/goblin.webm" ? { baseTexture: { resource: { source: baseVid } } } : null) },
      helpers: { media: { VideoHelper: FakeVH7 } }
    };
    // placeables is EMPTY (scene loading), but scene.tokens already has a ring token using goblin.webm!
    globalThis.canvas = {
      tokens: { placeables: [] },
      scene: {
        tokens: [
          { ring: { enabled: false }, texture: { src: "modules/tokens/goblin.webm" } },
          { ring: { enabled: true, subject: {} }, flags: { "multiple-rings": { subjectVideo: "modules/tokens/goblin.webm" } }, texture: { src: "static.webp" } }
        ]
      }
    };
    patchSharedVideoTokenPool();
    const tPlain1 = new FakeTok7({ ring: { enabled: false }, texture: { src: "modules/tokens/goblin.webm" } });
    const tPlain2 = new FakeTok7({ ring: { enabled: false }, texture: { src: "modules/tokens/goblin.webm" } });
    await Promise.all([tPlain1._draw(), tPlain2._draw()]);
    assert.equal(cloneCalls, 2, "must not pool goblin.webm when a scene.tokens ring token uses it with multiple-rings");

    // 8. perf-sheets: onMaximize still renders dirty inventory in gv-mode-grid (unlike changeTab)
    globalThis.game = { modules: new Map([["gridventory", { active: true }]]) };
    const ctrl = createLazyHiddenTabsController({ isEnabled: () => true });
    let renderCalls = 0;
    const invSec = {
      classList: { contains: (c) => c === "tab" || c === "gv-mode-grid" },
      querySelectorAll: () => [],
      style: { display: "" }
    };
    const featSec = {
      classList: { contains: (c) => c === "tab" || c === "active" },
      querySelectorAll: () => [],
      style: { display: "" }
    };
    const sheet = {
      rendered: true,
      minimized: false,
      actor: { system: { attributes: { hp: { value: 10 } } }, effects: [] },
      constructor: { TABS: [{ tab: "features" }, { tab: "inventory" }] },
      tabGroups: { primary: "features" },
      element: {
        classList: { contains: () => false },
        querySelector: (sel) => (sel.includes('"inventory"') ? invSec : (sel.includes('"features"') ? featSec : null))
      },
      render: () => { renderCalls++; }
    };
    // Mark inventory dirty while on features
    ctrl.filterRenderParts(sheet, { parts: ["features", "inventory"] }, false);
    assert.equal(ctrl.hasDirtyTab(sheet, "inventory"), true);
    // Regular changeTab on gv-mode-grid yields to Gridventory (no double render)
    assert.equal(ctrl.onTabChanged(sheet, "inventory", "primary"), false);
    assert.equal(renderCalls, 0);
    // Now mark dirty again, switch primary to inventory while minimized, and maximize -> MUST render!
    ctrl.filterRenderParts(sheet, { parts: ["features", "inventory"] }, false);
    sheet.tabGroups.primary = "inventory";
    assert.equal(ctrl.hasDirtyTab(sheet, "inventory"), true);
    assert.equal(ctrl.onMaximize(sheet), true, "onMaximize must render dirty gv-mode-grid inventory because changeTab did not fire");
    assert.equal(renderCalls, 1);
  } finally {
    _resetVideoPoolForTests();
    restoreStandardDepthMaskAutoRender();
    resetCpuCaches();
    _resetWrapperRegistryForTests();
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    globalThis.CONST = prevConst;
    globalThis.ClipperLib = prevClipper;
    globalThis.PIXI = prevPixi;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
    PERF_CONFIG.perfAutoCulling = prevAuto;
    PERF_CONFIG.perfVideoCulling = prevVid;
  }
});

test("Review Round 3 Bug 1: actorFinalRollDataCache declares ignoreConflictsWith dae and cloneRollDataSafe preserves non-enumerable DAE getters/properties", async () => {
  const { patchActorAndRollMicroCaches, _resetActorMicroCachesForTests, resetCpuCaches } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    const events = [];
    const origRegister = globalThis.libWrapper.register.bind(globalThis.libWrapper);
    globalThis.libWrapper.register = (mod, target, fn, type) => {
      events.push({ kind: "register", mod, target, type });
      return origRegister(mod, target, fn, type);
    };
    globalThis.libWrapper.ignore_conflicts = (mod, other, targets) => {
      events.push({ kind: "ignore", mod, other, targets: Array.isArray(targets) ? [...targets] : [targets] });
    };

    _resetWrapperRegistryForTests();
    _resetActorMicroCachesForTests();
    resetCpuCaches();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    globalThis.game = { modules: new Map([["dae", { active: true }]]) };

    let tokenGetterCalls = 0;
    const fakeTokenObj = { id: "tok1", uuid: "Scene.s1.Token.tok1" };
    let rollDataBuilds = 0;

    class FakeDaeActor {
      applyActiveEffects(phase) {
        if (phase === "final") {
          this.rd1 = this.getRollData();
          this.rd2 = this.getRollData();
        }
      }
      getRollData() {
        rollDataBuilds++;
        const data = { attributes: { hp: { value: 25 } } };
        Object.defineProperty(data, "token", {
          configurable: true,
          enumerable: false,
          get() {
            tokenGetterCalls++;
            return fakeTokenObj;
          }
        });
        Object.defineProperty(data, "tokenUuid", {
          configurable: true,
          enumerable: false,
          get() {
            return data._tokenUuid ?? fakeTokenObj.uuid;
          },
          set(uuid) {
            data._tokenUuid = uuid;
          }
        });
        Object.defineProperty(data, "tokenId", {
          configurable: true,
          enumerable: false,
          writable: true,
          value: "tok1"
        });
        Object.defineProperty(data, "nestedHidden", {
          configurable: true,
          enumerable: false,
          writable: true,
          value: { flag: 1 }
        });
        return data;
      }
    }

    globalThis.CONFIG = { Actor: { documentClass: FakeDaeActor } };
    globalThis.foundry = { documents: { Actor: FakeDaeActor } };

    patchActorAndRollMicroCaches();

    const ignoreIdx = events.findIndex(
      (e) => e.kind === "ignore" &&
        (Array.isArray(e.other) ? e.other.includes("dae") : e.other === "dae") &&
        e.targets.includes("CONFIG.Actor.documentClass.prototype.getRollData")
    );
    const regIdx = events.findIndex(
      (e) => e.kind === "register" && e.target === "CONFIG.Actor.documentClass.prototype.getRollData"
    );
    assert.ok(ignoreIdx >= 0, "must call libWrapper.ignore_conflicts for dae on Actor#getRollData");
    assert.ok(regIdx > ignoreIdx, "ignore_conflicts for dae must precede libWrapper.register");

    const actor = new FakeDaeActor();
    actor.applyActiveEffects("final");
    assert.equal(rollDataBuilds, 1, "second getRollData() in final phase must hit cache");
    assert.equal(tokenGetterCalls, 0, "cloning must not eagerly invoke non-enumerable getter");

    // Both clones preserve non-enumerable DAE properties/accessors and remain non-enumerable
    for (const rd of [actor.rd1, actor.rd2]) {
      assert.equal(Object.keys(rd).includes("token"), false, "token must remain non-enumerable");
      assert.equal(Object.keys(rd).includes("tokenUuid"), false, "tokenUuid must remain non-enumerable");
      assert.equal(Object.keys(rd).includes("tokenId"), false, "tokenId must remain non-enumerable");
      assert.equal(typeof Object.getOwnPropertyDescriptor(rd, "token")?.get, "function", "token getter must be preserved");
      assert.equal(rd.token, fakeTokenObj, "token getter must resolve to live Token");
      assert.equal(rd.tokenUuid, "Scene.s1.Token.tok1", "tokenUuid getter must resolve");
      assert.equal(rd.tokenId, "tok1", "non-enumerable tokenId data property must be preserved");
    }
    assert.equal(tokenGetterCalls, 2, "token getter ran only when explicitly accessed on clones");
    // Non-enumerable plain object value must still be cloned safely (no cross-clone mutation)
    actor.rd1.nestedHidden.flag = 99;
    assert.equal(actor.rd2.nestedHidden.flag, 1, "non-enumerable plain object value must be cloned");
    // Closure-bound DAE setter on clone1 must NOT poison cached data or clone2
    actor.rd1.tokenUuid = "Scene.override.Token.tok99";
    assert.equal(actor.rd1.tokenUuid, "Scene.override.Token.tok99", "clone1 observes its own local tokenUuid override");
    assert.equal(actor.rd2.tokenUuid, "Scene.s1.Token.tok1", "clone2 must not be poisoned by clone1 setter write");
  } finally {
    _resetActorMicroCachesForTests();
    _resetWrapperRegistryForTests();
    resetCpuCaches();
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("Review Round 3 Bug 2: TokenImpostorLayer & TokenStreamer ignore hearing/imprecise modes and filter special detection by levelId", async () => {
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");
  const { TokenStreamer } = await import("../scripts/token-streamer.mjs");

  const prevCanvas = globalThis.canvas;
  const prevConfig = globalThis.CONFIG;
  const prevGame = globalThis.game;
  const prevConst = globalThis.CONST;

  try {
    globalThis.CONST = { DOCUMENT_OWNERSHIP_LEVELS: { NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3 } };
    globalThis.CONFIG = {
      specialStatusEffects: { INVISIBLE: "invisible", BURROW: "burrow" },
      Canvas: {
        detectionModes: {
          basicSight: { imprecise: false },
          lightPerception: { imprecise: false },
          hearing: { imprecise: true },
          feelTremor: { imprecise: true },
          seeInvisibility: { imprecise: false }
        }
      }
    };
    globalThis.game = {
      user: { id: "u1", isGM: false },
      modules: new Map([["vision-5e", { active: true }]])
    };

    const makeVs = (modes, { x = 100, y = 100, levelId = "lvl1", useDataLevel = false, active = true } = {}) => ({
      active,
      x,
      y,
      ...(useDataLevel ? { data: { level: levelId } } : { level: { id: levelId } }),
      object: { document: { detectionModes: modes } }
    });

    const impostors = Object.create(TokenImpostorLayer.prototype);
    impostors.fadeOverrides = new Map();

    // 1. hearing (by id, even if CONFIG.Canvas.detectionModes lacks entry) and imprecise feelTremor must NOT detect invisible/stealthed tokens
    globalThis.canvas = {
      dimensions: { size: 100, distance: 5 },
      grid: { size: 100 },
      level: { id: "lvl1" },
      visibility: { tokenVision: true, testVisibility: () => true },
      effects: {
        visionSources: new Set([
          makeVs([{ id: "hearing", enabled: true, range: 60 }, { id: "feelTremor", enabled: true, range: 60 }], { levelId: "lvl1" })
        ])
      }
    };
    assert.equal(impostors._passesSpecialDetectionRange(100, 100, 100, 100, "lvl1"), false, "hearing & imprecise feelTremor must not pass special detection range");
    assert.equal(impostors._hasSpecialDetectionMode("lvl1"), false, "hearing & imprecise feelTremor must not count as special detection mode");

    // Also verify hearing is skipped even when CONFIG.Canvas.detectionModes is undefined
    const savedModes = globalThis.CONFIG.Canvas.detectionModes;
    globalThis.CONFIG.Canvas.detectionModes = undefined;
    globalThis.canvas.effects.visionSources = new Set([
      makeVs([{ id: "hearing", enabled: true, range: 60 }], { levelId: "lvl1" })
    ]);
    assert.equal(impostors._passesSpecialDetectionRange(100, 100, 100, 100, "lvl1"), false, "hearing id must be skipped even without CONFIG.Canvas.detectionModes");
    assert.equal(impostors._hasSpecialDetectionMode("lvl1"), false, "hearing id must be skipped in _hasSpecialDetectionMode without CONFIG");
    globalThis.CONFIG.Canvas.detectionModes = savedModes;

    // 2. Precise seeInvisibility on lvl2 must NOT reveal a token on lvl1 (both vs.level.id and vs.data.level)
    globalThis.canvas.effects.visionSources = new Set([
      makeVs([{ id: "seeInvisibility", enabled: true, range: 60 }], { levelId: "lvl2" }),
      makeVs([{ id: "seeInvisibility", enabled: true, range: 60 }], { levelId: "lvl3", useDataLevel: true })
    ]);
    assert.equal(impostors._passesSpecialDetectionRange(100, 100, 100, 100, "lvl1"), false, "seeInvisibility on lvl2/lvl3 must not detect token on lvl1");
    assert.equal(impostors._hasSpecialDetectionMode("lvl1"), false, "_hasSpecialDetectionMode must filter by levelId");
    assert.equal(impostors._passesSpecialDetectionRange(100, 100, 100, 100, "lvl2"), true, "seeInvisibility on lvl2 detects token on lvl2");
    assert.equal(impostors._hasSpecialDetectionMode("lvl2"), true, "_hasSpecialDetectionMode returns true on matching lvl2");
    assert.equal(impostors._passesSpecialDetectionRange(100, 100, 100, 100, "lvl3"), true, "vs.data.level matching lvl3 detects token on lvl3");
    assert.equal(impostors._hasSpecialDetectionMode("lvl3"), true, "_hasSpecialDetectionMode matches vs.data.level");

    // 3. TokenStreamer._canUserControlDoc passes doc levelId so cross-level seeInvisibility never allows targeting an invisible enemy
    const streamer = Object.create(TokenStreamer.prototype);
    streamer.impostors = impostors;
    streamer.controller = null;
    const invisDocLvl1 = {
      id: "e1",
      viewed: true,
      x: 50,
      y: 50,
      width: 1,
      height: 1,
      level: "lvl1",
      _source: { x: 50, y: 50, width: 1, height: 1, level: "lvl1", hidden: false },
      isLazyDelta: false,
      hasStatusEffect: (st) => st === "invisible",
      testUserPermission: () => false
    };
    assert.equal(streamer._canUserControlDoc(invisDocLvl1, null), false, "TokenStreamer must deny targeting invisible enemy on lvl1 when seeInvisibility is only on lvl2");

    // When seeInvisibility IS on lvl1, targeting is allowed
    globalThis.canvas.effects.visionSources = new Set([
      makeVs([{ id: "seeInvisibility", enabled: true, range: 60 }], { levelId: "lvl1" })
    ]);
    assert.equal(streamer._canUserControlDoc(invisDocLvl1, null), true, "TokenStreamer allows targeting when same-level seeInvisibility is in range");
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.CONFIG = prevConfig;
    globalThis.game = prevGame;
    globalThis.CONST = prevConst;
  }
});

test("Review Round 3 Bug 3: valueHasResourceFormula handles depth 7 & count > 32 conservatively, and perf-sheets renders active tab when actor has HP-dependent item formula", async () => {
  const { isSkippableResourceItem, hasResourceSensitiveItemFormulas, resetCpuCaches } = await import("../scripts/perf-cpu.mjs");
  const { createLazyHiddenTabsController } = await import("../scripts/perf-sheets.mjs");

  resetCpuCaches();

  // 1. Depth 6: activities.<id>.damage.parts[0].bonus
  const itemDepth6 = {
    type: "weapon",
    _source: {
      system: {
        activities: {
          act1: {
            damage: {
              parts: [{ bonus: "@attributes.hp.value" }]
            }
          }
        }
      }
    }
  };
  assert.equal(hasResourceSensitiveItemFormulas(itemDepth6), true, "depth 6 formula must be detected");
  assert.equal(isSkippableResourceItem(itemDepth6), false, "depth 6 item must not be skipped");

  // 2. Depth 7: activities.<id>.damage.parts[0].custom.formula
  const itemDepth7 = {
    type: "feat",
    _source: {
      system: {
        activities: {
          act1: {
            damage: {
              parts: [{ custom: { enabled: true, formula: "1d8 + @attributes.hp.max" } }]
            }
          }
        }
      }
    }
  };
  assert.equal(hasResourceSensitiveItemFormulas(itemDepth7), true, "depth 7 custom.formula must be detected");
  assert.equal(isSkippableResourceItem(itemDepth7), false, "depth 7 item must not be skipped");

  // 3. Depth 6: activities.<id>.uses.recovery[0].formula
  const itemRecoveryDepth6 = {
    type: "feat",
    _source: {
      system: {
        activities: {
          act1: {
            uses: {
              recovery: [{ period: "sr", formula: "@attributes.hp.pct" }]
            }
          }
        }
      }
    }
  };
  assert.equal(hasResourceSensitiveItemFormulas(itemRecoveryDepth6), true, "depth 6 uses.recovery[0].formula must be detected");

  // 4. Collection with > 32 entries must conservatively return true (even if first 32 have no resource formula)
  const makeFakeCollection = (n) => {
    const arr = [];
    for (let i = 0; i < n; i++) arr.push({ _source: { formula: "1d4" } });
    return Object.create({ values: () => arr.values() });
  };
  const item32 = { type: "feat", _source: { system: { activities: makeFakeCollection(32) } } };
  const item33 = { type: "feat", _source: { system: { activities: makeFakeCollection(33) } } };
  assert.equal(hasResourceSensitiveItemFormulas(item32), false, "32 plain entries must return false");
  assert.equal(hasResourceSensitiveItemFormulas(item33), true, ">32 entries must conservatively return true");
  assert.equal(isSkippableResourceItem(item33), false, ">32 entries item must not be skipped");

  // 5. perf-sheets: active HP_INDEPENDENT_TABS tab is NOT skipped on hpOnly when actor has HP-dependent item formula
  const ctrl = createLazyHiddenTabsController({ isEnabled: () => true });
  const featSec = { classList: { contains: (c) => c === "tab" || c === "active" }, querySelectorAll: () => [], style: { display: "" } };
  const invSec = { classList: { contains: (c) => c === "tab" }, querySelectorAll: () => [], style: { display: "" } };
  const makeSheet = (items) => ({
    rendered: true,
    minimized: false,
    actor: { system: { attributes: { hp: { value: 20 } } }, effects: [], items },
    constructor: { TABS: [{ tab: "features" }, { tab: "inventory" }] },
    tabGroups: { primary: "features" },
    element: {
      classList: { contains: () => false },
      querySelector: (sel) => (sel.includes('"features"') ? featSec : (sel.includes('"inventory"') ? invSec : null))
    }
  });
  const hpOpts = () => ({
    parts: ["header", "features", "inventory"],
    renderContext: "updateActor",
    renderData: { system: { attributes: { hp: { value: 18 } } } }
  });

  const plainSheet = makeSheet([item32]);
  const plainOpts = hpOpts();
  ctrl.filterRenderParts(plainSheet, plainOpts, false);
  assert.equal(plainOpts.parts.includes("features"), false, "plain actor skips HP-independent active tab on positive HP change");
  assert.equal(ctrl.hasDirtyTab(plainSheet, "inventory"), false, "plain actor keeps hidden HP-independent tab clean");

  const formulaSheet = makeSheet([itemDepth7]);
  const formulaOpts = hpOpts();
  ctrl.filterRenderParts(formulaSheet, formulaOpts, false);
  assert.equal(formulaOpts.parts.includes("features"), true, "actor with HP-dependent item formula must NOT skip active features tab");
  assert.equal(ctrl.hasDirtyTab(formulaSheet, "inventory"), true, "actor with HP-dependent item formula marks hidden tab dirty for later refresh");

  // 6. DataModel-like system object without top-level item._source (relies on nested _source)
  class FakeWeaponData {
    constructor(src) { this._source = src; }
  }
  const dmItem = {
    type: "weapon",
    system: new FakeWeaponData({ damage: { base: { bonus: "@attributes.hp.value" } } })
  };
  assert.equal(hasResourceSensitiveItemFormulas(dmItem), true, "DataModel with _source must be traversed");

  // 7. noCanvas client must still register item cache invalidation hooks so edited items invalidate _itemFormulaSensitivityCache
  const prevGame = globalThis.game;
  const prevHooks = globalThis.Hooks;
  try {
    const hookMap = new Map();
    globalThis.Hooks = {
      on(name, fn) {
        if (!hookMap.has(name)) hookMap.set(name, []);
        hookMap.get(name).push(fn);
      },
      once() {},
      off() {}
    };
    globalThis.game = {
      settings: { get: (ns, key) => (ns === "core" && key === "noCanvas") }
    };
    const noCanvasCpu = await import("../scripts/perf-cpu.mjs?noCanvasFormulaInvalidation=1");
    noCanvasCpu.installCpuPerfEngine();
    const mutableItem = { type: "feat", _source: { system: { formula: "1d6" } } };
    assert.equal(noCanvasCpu.hasResourceSensitiveItemFormulas(mutableItem), false);
    mutableItem._source.system.formula = "1d6 + @attributes.hp.value";
    for (const fn of hookMap.get("updateItem") ?? []) fn(mutableItem);
    assert.equal(
      noCanvasCpu.hasResourceSensitiveItemFormulas(mutableItem),
      true,
      "updateItem hook must invalidate item formula cache even on core.noCanvas clients"
    );
  } finally {
    globalThis.game = prevGame;
    globalThis.Hooks = prevHooks;
  }
});

test("Review Round 3 Bug 4: perf-chat handleDeleteMessage flushes #olderUnloaded after anchor delete in both 3a (promoted anchor) and 3b (all unloaded invisible -> null anchor)", async () => {
  const { ChatLogLimiterState } = await import("../scripts/perf-chat.mjs");

  const makeHarness = () => {
    const log = {
      children: [],
      prepend(...els) { this.children.unshift(...els); }
    };
    const makeLi = (id) => ({
      dataset: { messageId: id },
      hidden: false,
      isConnected: true,
      classList: { contains: () => false },
      toggleAttribute(name, force) { if (name === "hidden") this.hidden = Boolean(force); },
      removeAttribute(name) { if (name === "hidden") this.hidden = false; },
      remove() {
        const i = log.children.indexOf(this);
        if (i >= 0) log.children.splice(i, 1);
        this.isConnected = false;
      },
      before(...els) {
        const i = log.children.indexOf(this);
        if (i >= 0) log.children.splice(i, 0, ...els);
      },
      after(...els) {
        const i = log.children.indexOf(this);
        if (i >= 0) log.children.splice(i + 1, 0, ...els);
      }
    });
    const scroller = { querySelector: () => log };
    const msgs = [
      { id: "m0", visible: false, logged: false },
      { id: "m1", visible: true, logged: true },
      { id: "m2", visible: true, logged: true },
      { id: "m3", visible: true, logged: true },
      { id: "m4", visible: true, logged: true },
      { id: "m5", visible: true, logged: true },
      { id: "m6", visible: true, logged: true },
      { id: "m7", visible: true, logged: true }
    ];
    for (const m of msgs.slice(1)) log.children.push(makeLi(m.id));
    const app = {
      rendered: true,
      isAtBottom: true,
      isPopout: false,
      constructor: { renderMessage: async (msg) => makeLi(msg.id) }
    };
    const st = new ChatLogLimiterState(app, scroller, () => ({ enabled: true, keepMessages: 5, loadOnScroll: false }), {
      getMessages: () => ({ contents: msgs, get: (id) => msgs.find((x) => x.id === id) }),
      onUnloaded: () => {},
      onRestored: () => {}
    });
    return { log, msgs, st };
  };

  // Scenario 3a: m1 (anchor) deleted -> #promoteAnchor promotes m2 (emptying unloaded, anchorId="m2") -> m0 in #olderUnloaded flushes before m2
  {
    const { log, msgs, st } = makeHarness();
    assert.equal(st.trim(), 1);
    assert.equal(st.anchorId, "m1");
    assert.deepEqual(st.unloaded, ["m2"]);

    msgs[0].visible = true;
    await st.handleUpdateMessage(() => { throw new Error("must defer older reveal"); }, msgs[0], {});
    // Simulate Foundry deleting m1 from game.messages before calling ChatLog#deleteMessage("m1")
    msgs.splice(1, 1);
    await st.handleDeleteMessage(async (id) => {
      const el = log.children.find((c) => c.dataset.messageId === id);
      el?.remove();
    }, "m1", {});

    assert.deepEqual(st.unloaded, []);
    assert.equal(st.anchorId, "m0", "3a: anchorId must advance to flushed older message m0");
    assert.deepEqual(
      log.children.map((c) => c.dataset.messageId),
      ["m0", "m2", "m3", "m4", "m5", "m6", "m7"],
      "3a: m0 must mount cleanly before promoted anchor m2"
    );
  }

  // Scenario 3b: m2 in unloaded became invisible -> deleting m1 causes #promoteAnchor to set anchorId=null -> handleDeleteMessage re-anchors to m3 and flushes m0 before m3
  {
    const { log, msgs, st } = makeHarness();
    assert.equal(st.trim(), 1);
    assert.equal(st.anchorId, "m1");
    assert.deepEqual(st.unloaded, ["m2"]);

    msgs[0].visible = true;
    await st.handleUpdateMessage(() => { throw new Error("must defer older reveal"); }, msgs[0], {});
    // m2 turns invisible silently (all remaining unloaded are unrenderable)
    msgs[2].visible = false;
    // Remove m1 from game.messages before deleteMessage("m1")
    msgs.splice(1, 1);
    await st.handleDeleteMessage(async (id) => {
      const el = log.children.find((c) => c.dataset.messageId === id);
      el?.remove();
    }, "m1", {});

    assert.deepEqual(st.unloaded, []);
    assert.equal(st.anchorId, "m0", "3b: anchorId must re-anchor to m3 and flush m0");
    assert.deepEqual(
      log.children.map((c) => c.dataset.messageId),
      ["m0", "m3", "m4", "m5", "m6", "m7"],
      "3b: m0 must mount cleanly before m3 even when #promoteAnchor left anchorId null"
    );
  }

  // Scenario 3c: handleUpdateMessage turns last unloaded invisible while anchorId is null -> #olderUnloaded still flushes
  {
    const { log, msgs, st } = makeHarness();
    assert.equal(st.trim(), 1);
    msgs[0].visible = true;
    await st.handleUpdateMessage(() => { throw new Error("must defer older reveal"); }, msgs[0], {});
    // Remove anchor DOM node externally so anchor is missing and anchorId becomes stale
    log.children[0].remove();
    msgs.splice(1, 1);
    msgs[1].visible = false; // m2 becomes invisible
    await st.handleUpdateMessage(() => {}, msgs[1], {});
    assert.deepEqual(st.unloaded, []);
    assert.equal(st.anchorId, "m0", "3c: handleUpdateMessage must re-anchor and flush m0");
    assert.deepEqual(
      log.children.map((c) => c.dataset.messageId),
      ["m0", "m3", "m4", "m5", "m6", "m7"],
      "3c: m0 must mount cleanly before m3"
    );
  }

  // Scenario 3d: empty DOM with non-empty #olderUnloaded still mounts m0 instead of dropping it
  {
    const { log, msgs, st } = makeHarness();
    assert.equal(st.trim(), 1);
    msgs[0].visible = true;
    await st.handleUpdateMessage(() => { throw new Error("must defer older reveal"); }, msgs[0], {});
    // Delete m2..m7 from messages and DOM, leaving only m0 (in #olderUnloaded) and m1 (anchor)
    msgs.splice(2);
    log.children.splice(1);
    st.unloaded.length = 0;
    msgs.splice(1, 1); // delete m1 from game.messages
    await st.handleDeleteMessage(async (id) => {
      const el = log.children.find((c) => c.dataset.messageId === id);
      el?.remove();
    }, "m1", {});
    assert.equal(st.anchorId, "m0", "3d: m0 becomes new anchor when DOM becomes empty");
    assert.deepEqual(
      log.children.map((c) => c.dataset.messageId),
      ["m0"],
      "3d: m0 must not be dropped when DOM is empty"
    );
  }
});

test("Review Round 3 Bug 5: perf-auto hasLivingMapTileAnimation recognizes non-empty burn-living-map array flags (swing, slew, chimneys, scuppers)", async () => {
  const { syncStandardDepthMaskOnDemand, restoreStandardDepthMaskAutoRender } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");

  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevAuto = PERF_CONFIG.perfAutoCulling;

  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfAutoCulling = true;
    globalThis.game = { modules: new Map([["burn-living-map", { active: true }]]) };

    for (const key of ["swing", "slew", "chimneys", "scuppers"]) {
      const dm = { autoRender: true, renderDirty: false, destroyed: false };
      globalThis.canvas = {
        ready: true,
        scene: { id: "s1", flags: {} },
        masks: { depth: dm },
        tiles: {
          placeables: [{
            document: {
              hidden: false,
              restrictions: { light: true },
              texture: { src: "assets/ship.webp" },
              flags: { "burn-living-map": { [key]: [{ id: 1 }] } }
            },
            mesh: { isVideo: false }
          }]
        }
      };
      assert.equal(syncStandardDepthMaskOnDemand(), false, `non-empty burn-living-map.${key} array must keep depth.autoRender enabled`);
      assert.equal(dm.autoRender, true, `depth.autoRender stays true for burn-living-map.${key}`);
      restoreStandardDepthMaskAutoRender();
    }

    // Empty arrays must NOT be treated as active animations
    const dmEmpty = { autoRender: true, renderDirty: false, destroyed: false };
    globalThis.canvas = {
      ready: true,
      scene: { id: "s1", flags: {} },
      masks: { depth: dmEmpty },
      tiles: {
        placeables: [{
          document: {
            hidden: false,
            restrictions: { light: true },
            texture: { src: "assets/ship.webp" },
            flags: { "burn-living-map": { swing: [], slew: [], chimneys: [], scuppers: [] } }
          },
          mesh: { isVideo: false }
        }]
      }
    };
    assert.equal(syncStandardDepthMaskOnDemand(), true, "empty burn-living-map arrays must allow on-demand depth mask");
    assert.equal(dmEmpty.autoRender, false);
    restoreStandardDepthMaskAutoRender();
  } finally {
    restoreStandardDepthMaskAutoRender();
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfAutoCulling = prevAuto;
  }
});

test("Review Round 3 Bug 6: patchTextureLoaderConcurrency disposes late primary asset and restores PIXI/TextureLoader caches after retry wins", async () => {
  const { patchTextureLoaderConcurrency, _resetTextureLoaderPatchForTests } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevPixi = globalThis.PIXI;
  const prevLw = globalThis.libWrapper;
  const prevLocation = globalThis.location;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevWarn = console.warn;

  try {
    console.warn = () => {};
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetTextureLoaderPatchForTests();
    PERF_CONFIG.perfEnabled = true;
    globalThis.location = { href: "http://localhost:30000/game" };
    const absSrc = "http://localhost:30000/assets/map.webp";
    const absBust = "http://localhost:30000/assets/map.webp?bust=1";

    const pixiCacheMap = new Map();
    const tlCacheMap = new Map();
    class FakeBaseTexture {
      constructor(id) { this.id = id; this.destroyed = false; this.destroyCalls = 0; }
      destroy() { this.destroyed = true; this.destroyCalls++; }
    }
    class FakeTexture {
      constructor(bt) { this.baseTexture = bt; this.destroyed = false; this.destroyCalls = 0; }
      destroy(destroyBase) {
        this.destroyed = true;
        this.destroyCalls++;
        if (destroyBase) this.baseTexture?.destroy?.();
      }
    }

    globalThis.PIXI = {
      BaseTexture: FakeBaseTexture,
      Texture: FakeTexture,
      Assets: {
        cache: {
          get: (k) => pixiCacheMap.get(k),
          set: (k, v) => pixiCacheMap.set(k, v),
          remove: (k) => pixiCacheMap.delete(k),
          has: (k) => pixiCacheMap.has(k)
        },
        loader: { promiseCache: {}, parsers: [] }
      }
    };

    let resolvePrimary = null;
    const retryBt = new FakeBaseTexture("retry-bt");
    const latePrimaryBt = new FakeBaseTexture("late-primary-bt");
    const latePrimaryTex = new FakeTexture(latePrimaryBt);

    class FakeTextureLoader {
      load(sources, options) { return { sources, options }; }
      getCache(k) { return tlCacheMap.get(k); }
      setCache(k, v) { tlCacheMap.set(k, v); }
      loadTexture(src) {
        if (src.includes("?bust=1")) {
          const retryTex = new FakeTexture(retryBt);
          // PixiJS v7 stores cache entries under absolute URL as well as relative key
          pixiCacheMap.set(absBust, retryTex);
          this.setCache(src, retryBt);
          return Promise.resolve(retryBt);
        }
        return new Promise((resolve) => {
          resolvePrimary = () => {
            // Simulate late primary overwriting PIXI.Assets.cache (both relative & absolute URLs) and TextureLoader cache
            pixiCacheMap.set(src, latePrimaryTex);
            pixiCacheMap.set(absSrc, latePrimaryTex);
            this.setCache(src, latePrimaryBt);
            resolve(latePrimaryBt);
          };
        });
      }
    }

    globalThis.foundry = {
      canvas: { TextureLoader: FakeTextureLoader },
      utils: { getCacheBustURL: (s) => `${s}?bust=1` }
    };

    assert.equal(patchTextureLoaderConcurrency({ stallTimeoutMs: 15, retryTimeoutMs: 500 }), true);
    const tl = new FakeTextureLoader();
    const res = await tl.loadTexture("assets/map.webp");
    assert.equal(res, retryBt, "retry winner must be returned");
    const winningPixiAsset = pixiCacheMap.get("assets/map.webp");
    assert.equal(winningPixiAsset?.baseTexture, retryBt, "PIXI.Assets.cache must hold Texture wrapping retry BaseTexture");
    assert.equal(pixiCacheMap.get(absSrc), winningPixiAsset, "PIXI.Assets.cache absolute URL must also hold winning retry Texture");
    assert.equal(tlCacheMap.get("assets/map.webp"), retryBt, "TextureLoader cache must hold retry BaseTexture");

    // Now the stalled primary finishes late and clobbers both relative & absolute PIXI cache entries + TL cache
    resolvePrimary();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(pixiCacheMap.get("assets/map.webp"), winningPixiAsset, "PIXI.Assets.cache relative key must be restored to retry asset");
    assert.equal(pixiCacheMap.get(absSrc), winningPixiAsset, "PIXI.Assets.cache absolute URL key must be restored to retry asset");
    assert.equal(tlCacheMap.get("assets/map.webp"), retryBt, "TextureLoader cache must be restored to retry asset");
    assert.equal(latePrimaryTex.destroyed, true, "stale late primary Texture wrapper must be destroyed");
    assert.equal(latePrimaryBt.destroyed, true, "stale late primary BaseTexture must be destroyed (no VRAM leak)");
    assert.equal(retryBt.destroyed, false, "winning retry BaseTexture must remain alive");
    assert.equal(winningPixiAsset.destroyed, false, "winning retry Texture must remain alive");
  } finally {
    console.warn = prevWarn;
    _resetTextureLoaderPatchForTests();
    _resetWrapperRegistryForTests();
    globalThis.foundry = prevFoundry;
    globalThis.PIXI = prevPixi;
    globalThis.libWrapper = prevLw;
    globalThis.location = prevLocation;
    PERF_CONFIG.perfEnabled = prevEn;
  }
});

test("Review Round 4 Bug 1: perf-sheets uses hasResourceSensitiveEffects for formula-driven effects without conditions (including empty eff.system.changes with populated eff.changes)", async () => {
  const { createLazyHiddenTabsController } = await import("../scripts/perf-sheets.mjs");
  const { hasResourceSensitiveEffects } = await import("../scripts/perf-cpu.mjs");

  const makeSection = (active = false) => ({
    style: { display: "" },
    classList: { contains: (c) => c === "tab" || (active && c === "active") },
    querySelectorAll: () => []
  });

  const makeSheet = (effects, activeTab = "features") => {
    const sections = {
      features: makeSection(activeTab === "features"),
      inventory: makeSection(activeTab === "inventory"),
      effects: makeSection(activeTab === "effects"),
      spells: makeSection(activeTab === "spells")
    };
    return {
      rendered: true,
      minimized: false,
      tabGroups: { primary: activeTab },
      constructor: { TABS: [{ tab: "features" }, { tab: "inventory" }, { tab: "effects" }, { tab: "spells" }] },
      actor: {
        system: { attributes: { hp: { value: 20 } } },
        allApplicableEffects: () => effects
      },
      element: {
        classList: { contains: () => false },
        querySelector: (sel) => {
          const m = sel.match(/data-application-part="([^"]+)"/);
          return m ? sections[m[1]] : null;
        }
      }
    };
  };

  const ctrl = createLazyHiddenTabsController({ isEnabled: () => true });

  // 1. Effect without `conditions`, with `eff.system.changes = []` and `eff.changes` referencing `@attributes.hp.value`
  const hpFormulaEff = {
    disabled: false,
    system: { changes: [] },
    changes: [{ key: "system.bonuses.mwak.damage", value: "@attributes.hp.value" }]
  };
  const hpSheet = makeSheet([hpFormulaEff], "features");
  assert.equal(hasResourceSensitiveEffects(hpSheet.actor), true, "hasResourceSensitiveEffects must inspect eff.changes even when eff.system.changes is []");
  const hpOpts = {
    parts: ["header", "features", "inventory", "effects"],
    renderContext: "updateActor",
    renderData: { system: { attributes: { hp: { value: 18 } } } }
  };
  ctrl.filterRenderParts(hpSheet, hpOpts, false);
  assert.equal(hpOpts.parts.includes("features"), true, "active features tab must NOT be skipped when effect change.value depends on @attributes.hp.value");
  assert.equal(ctrl.hasDirtyTab(hpSheet, "inventory"), true, "hidden inventory tab must be marked dirty");
  assert.equal(ctrl.hasDirtyTab(hpSheet, "effects"), true, "hidden effects tab must be marked dirty");

  // 2. Effect without `conditions`, referencing `@spells.pact.value` on spellSlotOnly update
  const pactFormulaEff = {
    disabled: false,
    system: { changes: [] },
    changes: [{ key: "system.bonuses.msak.attack", value: "@spells.pact.value" }]
  };
  const pactSheet = makeSheet([pactFormulaEff], "inventory");
  assert.equal(hasResourceSensitiveEffects(pactSheet.actor), true, "hasResourceSensitiveEffects must detect @spells.pact.value in eff.changes");
  const spellOpts = {
    parts: ["header", "inventory", "features", "spells"],
    renderContext: "updateActor",
    renderData: { system: { spells: { pact: { value: 1 } } } }
  };
  ctrl.filterRenderParts(pactSheet, spellOpts, false);
  assert.equal(spellOpts.parts.includes("inventory"), true, "active inventory tab must NOT be skipped when effect change.value depends on @spells.pact.value");
  assert.equal(ctrl.hasDirtyTab(pactSheet, "features"), true, "hidden features tab must be marked dirty on spellSlotOnly with pact-dependent effect");
  assert.equal(ctrl.hasDirtyTab(pactSheet, "spells"), true, "hidden spells tab must be marked dirty (no in-place pip bypass)");

  // 3. Disabled formula effect must NOT block skipping HP-independent tabs
  const disabledSheet = makeSheet([{ ...hpFormulaEff, disabled: true }], "features");
  assert.equal(hasResourceSensitiveEffects(disabledSheet.actor), false);
  const disabledOpts = {
    parts: ["header", "features", "inventory"],
    renderContext: "updateActor",
    renderData: { system: { attributes: { hp: { value: 18 } } } }
  };
  ctrl.filterRenderParts(disabledSheet, disabledOpts, false);
  assert.equal(disabledOpts.parts.includes("features"), false, "disabled effect must still allow skipping HP-independent active tab");
  assert.equal(ctrl.hasDirtyTab(disabledSheet, "inventory"), false, "disabled effect keeps hidden HP-independent tab clean");

  // 4. Structured object change.value and top-level eff.conditions must be detected
  const objValEff = {
    disabled: false,
    changes: [{ key: "system.bonuses.mwak.damage", value: { formula: "@attributes.hp.value" } }]
  };
  assert.equal(hasResourceSensitiveEffects({ allApplicableEffects: () => [objValEff] }), true, "structured object change.value referencing attributes.hp must be detected");
  const topCondEff = { disabled: false, conditions: [{ k: "attributes.hp.value", o: "lte", v: 10 }], changes: [] };
  assert.equal(hasResourceSensitiveEffects({ allApplicableEffects: () => [topCondEff] }), true, "top-level eff.conditions must be detected");

  // 5. Active `spells` tab with real `.pips` DOM: pact-dependent effect must block in-place `.pips` bypass
  const makeSpellsPipSheet = (effects) => {
    const pipButtons = [
      { className: "pip filled", ariaLabel: "", ariaPressed: "true", dataset: {}, getAttribute(k) { return k === "aria-pressed" ? this.ariaPressed : null; }, setAttribute(k, v) { if (k === "aria-pressed") this.ariaPressed = v; }, remove() {} },
      { className: "pip filled", ariaLabel: "", ariaPressed: "true", dataset: {}, getAttribute(k) { return k === "aria-pressed" ? this.ariaPressed : null; }, setAttribute(k, v) { if (k === "aria-pressed") this.ariaPressed = v; }, remove() {} }
    ];
    const pipsEl = {
      children: pipButtons,
      querySelectorAll: () => pipButtons,
      closest: () => null
    };
    const spellsSec = {
      style: { display: "" },
      classList: { contains: (c) => c === "tab" || c === "active" },
      querySelectorAll: () => [],
      querySelector: (sel) => (sel === '.pips[data-prop="system.spells.pact.value"]' ? pipsEl : null)
    };
    const sections = {
      spells: spellsSec,
      features: makeSection(false)
    };
    return {
      rendered: true,
      minimized: false,
      isEditMode: false,
      tabGroups: { primary: "spells" },
      constructor: { TABS: [{ tab: "spells" }, { tab: "features" }] },
      actor: {
        system: { attributes: { hp: { value: 20 } }, spells: { pact: { value: 1, max: 2 } } },
        statuses: new Set(),
        allApplicableEffects: () => effects
      },
      element: {
        classList: { contains: () => false },
        querySelector: (sel) => {
          const m = sel.match(/data-application-part="([^"]+)"/);
          return m ? sections[m[1]] : null;
        }
      },
      _pipButtons: pipButtons
    };
  };
  const controlSpellsSheet = makeSpellsPipSheet([]);
  const controlSpellsOpts = {
    parts: ["header", "spells", "features"],
    renderContext: "updateActor",
    renderData: { system: { spells: { pact: { value: 1 } } } }
  };
  ctrl.filterRenderParts(controlSpellsSheet, controlSpellsOpts, false);
  assert.equal(controlSpellsOpts.parts.includes("spells"), false, "control: without sensitive effects, active spells tab uses in-place .pips bypass");
  assert.equal(controlSpellsSheet._pipButtons[1].className, "pip", "control: second pact pip updated in-place to expended");

  const guardedSpellsSheet = makeSpellsPipSheet([pactFormulaEff]);
  const guardedSpellsOpts = {
    parts: ["header", "spells", "features"],
    renderContext: "updateActor",
    renderData: { system: { spells: { pact: { value: 1 } } } }
  };
  ctrl.filterRenderParts(guardedSpellsSheet, guardedSpellsOpts, false);
  assert.equal(guardedSpellsOpts.parts.includes("spells"), true, "pact-dependent effect must block in-place .pips bypass on active spells tab");
  assert.equal(guardedSpellsSheet._pipButtons[1].className, "pip filled", "in-place .pips mutation must NOT run when blocked by resource-sensitive effect");
});

test("Review Round 4 Bug 2: perf-chat #flushOlderUnloadedIfReady refreshes snapshot messages.contents when mNew arrives during await renderMessage on empty DOM", async () => {
  const { ChatLogLimiterState } = await import("../scripts/perf-chat.mjs");

  const log = {
    children: [],
    prepend(...els) { this.children.unshift(...els); },
    append(...els) { this.children.push(...els); }
  };
  const makeLi = (id) => ({
    dataset: { messageId: id },
    hidden: false,
    isConnected: true,
    classList: { contains: () => false },
    toggleAttribute(name, force) { if (name === "hidden") this.hidden = Boolean(force); },
    removeAttribute(name) { if (name === "hidden") this.hidden = false; },
    remove() {
      const i = log.children.indexOf(this);
      if (i >= 0) log.children.splice(i, 1);
      this.isConnected = false;
    },
    before(...els) {
      const i = log.children.indexOf(this);
      if (i >= 0) log.children.splice(i, 0, ...els);
    },
    after(...els) {
      const i = log.children.indexOf(this);
      if (i >= 0) log.children.splice(i + 1, 0, ...els);
    }
  });
  const scroller = { querySelector: () => log };
  const msgs = [
    { id: "m0", visible: false, logged: false },
    { id: "m1", visible: true, logged: true },
    { id: "m2", visible: true, logged: true },
    { id: "m3", visible: true, logged: true },
    { id: "m4", visible: true, logged: true },
    { id: "m5", visible: true, logged: true },
    { id: "m6", visible: true, logged: true },
    { id: "m7", visible: true, logged: true }
  ];
  for (const m of msgs.slice(1)) log.children.push(makeLi(m.id));

  // Emulate Foundry Collection#contents returning a fresh snapshot array on every access
  const messagesCollection = {
    get contents() { return [...msgs]; },
    get(id) { return msgs.find((x) => x.id === id); }
  };

  let releaseRenderM0 = null;
  let notifyRenderM0Started = null;
  const renderM0Started = new Promise((r) => { notifyRenderM0Started = r; });

  const app = {
    rendered: true,
    isAtBottom: true,
    isPopout: false,
    constructor: {
      renderMessage: async (msg) => {
        if (msg.id === "m0") {
          notifyRenderM0Started();
          await new Promise((r) => { releaseRenderM0 = r; });
        }
        return makeLi(msg.id);
      }
    }
  };
  const st = new ChatLogLimiterState(app, scroller, () => ({ enabled: true, keepMessages: 5, loadOnScroll: false }), {
    getMessages: () => messagesCollection,
    onUnloaded: () => {},
    onRestored: () => {}
  });

  // 1. Trim m2 (anchorId = m1, unloaded = [m2]), reveal older m0 -> queued in #olderUnloaded
  assert.equal(st.trim(), 1);
  assert.equal(st.anchorId, "m1");
  msgs[0].visible = true;
  await st.handleUpdateMessage(() => { throw new Error("must defer older reveal"); }, msgs[0], {});

  // 2. Empty everything except m0 (in #olderUnloaded) and m1 (anchor), then delete m1 so DOM is empty
  msgs.splice(2);
  log.children.splice(1);
  st.unloaded.length = 0;
  msgs.splice(1, 1); // m1 removed from game.messages before ChatLog#deleteMessage("m1")
  const delProm = st.handleDeleteMessage(async (id) => {
    const el = log.children.find((c) => c.dataset.messageId === id);
    el?.remove();
  }, "m1", {});

  await renderM0Started;
  // DOM is empty right now, and #flushOlderUnloadedIfReady is suspended in await #render(["m0"])
  assert.equal(log.children.length, 0, "DOM must be empty while m0 is rendering");

  // 3. While m0 is rendering, a brand-new message mNew arrives in game.messages and mounts into DOM
  const mNew = { id: "mNew", visible: true, logged: true };
  msgs.push(mNew);
  log.append(makeLi("mNew"));

  // 4. Resume m0 render -> #flushOlderUnloadedIfReady must re-read snapshot contents, find mNew, and mount m0 before mNew
  releaseRenderM0();
  await delProm;

  assert.equal(st.anchorId, "m0", "anchorId must advance to mounted older message m0");
  assert.equal(msgs[0].logged, true, "m0 must be marked logged");
  assert.deepEqual(
    log.children.map((c) => c.dataset.messageId),
    ["m0", "mNew"],
    "m0 must be mounted before newly arrived mNew without being silently dropped"
  );
});

test("Review Round 4 Bug 2 edge cases: multi-pending flush keeps all pending IDs inFlight against concurrent updateMessage and preserves chronological order when older or newer messages arrive during await", async () => {
  const { ChatLogLimiterState } = await import("../scripts/perf-chat.mjs");

  const makeHarness = (rawMsgs, domSliceStart, holdId) => {
    const log = {
      children: [],
      prepend(...els) { this.children.unshift(...els); },
      append(...els) { this.children.push(...els); }
    };
    const makeLi = (id) => ({
      dataset: { messageId: id },
      hidden: false,
      isConnected: true,
      updated: 0,
      classList: { contains: () => false },
      toggleAttribute(name, force) { if (name === "hidden") this.hidden = Boolean(force); },
      removeAttribute(name) { if (name === "hidden") this.hidden = false; },
      remove() {
        const i = log.children.indexOf(this);
        if (i >= 0) log.children.splice(i, 1);
        this.isConnected = false;
      },
      before(...els) {
        const i = log.children.indexOf(this);
        if (i >= 0) log.children.splice(i, 0, ...els);
      },
      after(...els) {
        const i = log.children.indexOf(this);
        if (i >= 0) log.children.splice(i + 1, 0, ...els);
      }
    });
    const msgs = rawMsgs.map((m) => ({ ...m }));
    for (const m of msgs.slice(domSliceStart)) log.children.push(makeLi(m.id));
    const messagesCollection = {
      get contents() { return [...msgs]; },
      get(id) { return msgs.find((x) => x.id === id); }
    };
    let releaseHold = null;
    let notifyHoldStarted = null;
    const holdStarted = new Promise((r) => { notifyHoldStarted = r; });
    const app = {
      rendered: true,
      isAtBottom: true,
      isPopout: false,
      constructor: {
        renderMessage: async (msg) => {
          if (msg.id === holdId) {
            notifyHoldStarted();
            await new Promise((r) => { releaseHold = r; });
          }
          return makeLi(msg.id);
        }
      }
    };
    const st = new ChatLogLimiterState(app, { querySelector: () => log }, () => ({ enabled: true, keepMessages: 5, loadOnScroll: false }), {
      getMessages: () => messagesCollection,
      onUnloaded: () => {},
      onRestored: () => {}
    });
    return { log, makeLi, msgs, st, holdStarted, releaseHold: () => releaseHold?.() };
  };

  // Case A: pending = [m0, m1], concurrent handleUpdateMessage(m0) while m1 is rendering must wait and update m0 in-place
  {
    const base = [
      { id: "m0", visible: false, logged: false },
      { id: "m1", visible: false, logged: false },
      { id: "m2", visible: true, logged: true },
      { id: "m3", visible: true, logged: true },
      { id: "m4", visible: true, logged: true },
      { id: "m5", visible: true, logged: true },
      { id: "m6", visible: true, logged: true },
      { id: "m7", visible: true, logged: true },
      { id: "m8", visible: true, logged: true }
    ];
    const h = makeHarness(base, 2, "m1");
    assert.equal(h.st.trim(), 1); // anchor=m2, unloaded=[m3]
    h.msgs[0].visible = true;
    await h.st.handleUpdateMessage(() => { throw new Error("must defer m0"); }, h.msgs[0], {});
    h.msgs[1].visible = true;
    await h.st.handleUpdateMessage(() => { throw new Error("must defer m1"); }, h.msgs[1], {});
    h.msgs.splice(3, 1); // delete unloaded m3 -> flush pending [m0, m1]
    const flushProm = h.st.handleDeleteMessage(async () => {}, "m3", {});
    await h.holdStarted;
    const updProm = h.st.handleUpdateMessage(async (m) => {
      const existing = h.log.children.find((c) => c.dataset.messageId === m.id);
      if (existing) existing.updated++;
      else h.log.append(h.makeLi(m.id));
    }, h.msgs[0], {});
    h.releaseHold();
    await Promise.all([flushProm, updProm]);
    assert.deepEqual(
      h.log.children.map((c) => c.dataset.messageId),
      ["m0", "m1", "m2", "m4", "m5", "m6", "m7", "m8"],
      "concurrent updateMessage(m0) must wait for multi-pending #olderFlush and never append m0 out of order"
    );
    assert.equal(h.log.children[0].updated, 1, "m0 must be updated in-place after mounting");
    assert.equal(h.st.anchorId, "m0");
  }

  // Case B: empty DOM, pending = [m0, m1], mNew arrives during await render(m1) -> [m0, m1, mNew]
  {
    const base = [
      { id: "m0", visible: false, logged: false },
      { id: "m1", visible: false, logged: false },
      { id: "m2", visible: true, logged: true },
      { id: "m3", visible: true, logged: true },
      { id: "m4", visible: true, logged: true },
      { id: "m5", visible: true, logged: true },
      { id: "m6", visible: true, logged: true },
      { id: "m7", visible: true, logged: true },
      { id: "m8", visible: true, logged: true }
    ];
    const h = makeHarness(base, 2, "m1");
    assert.equal(h.st.trim(), 1);
    h.msgs[0].visible = true;
    await h.st.handleUpdateMessage(() => { throw new Error("must defer m0"); }, h.msgs[0], {});
    h.msgs[1].visible = true;
    await h.st.handleUpdateMessage(() => { throw new Error("must defer m1"); }, h.msgs[1], {});
    h.msgs.splice(3);
    h.log.children.splice(1);
    h.st.unloaded.length = 0;
    h.msgs.splice(2, 1);
    const delProm = h.st.handleDeleteMessage(async (id) => {
      h.log.children.find((c) => c.dataset.messageId === id)?.remove();
    }, "m2", {});
    await h.holdStarted;
    const mNew = { id: "mNew", visible: true, logged: true };
    h.msgs.push(mNew);
    h.log.append(h.makeLi("mNew"));
    h.releaseHold();
    await delProm;
    assert.deepEqual(
      h.log.children.map((c) => c.dataset.messageId),
      ["m0", "m1", "mNew"],
      "both m1 and m0 in pending must mount cleanly before newly arrived mNew"
    );
    assert.equal(h.st.anchorId, "m0");
  }

  // Case C: empty DOM, pending = [m1, m2], older m0 mounts during await render(m2) -> [m0, m1, m2] with anchorId=m0
  {
    const base = [
      { id: "m0", visible: false, logged: false },
      { id: "m1", visible: false, logged: false },
      { id: "m2", visible: false, logged: false },
      { id: "m3", visible: true, logged: true },
      { id: "m4", visible: true, logged: true },
      { id: "m5", visible: true, logged: true },
      { id: "m6", visible: true, logged: true },
      { id: "m7", visible: true, logged: true },
      { id: "m8", visible: true, logged: true },
      { id: "m9", visible: true, logged: true }
    ];
    const h = makeHarness(base, 3, "m2");
    assert.equal(h.st.trim(), 1); // anchor=m3, unloaded=[m4]
    h.msgs[1].visible = true;
    await h.st.handleUpdateMessage(() => { throw new Error("must defer m1"); }, h.msgs[1], {});
    h.msgs[2].visible = true;
    await h.st.handleUpdateMessage(() => { throw new Error("must defer m2"); }, h.msgs[2], {});
    h.msgs.splice(4);
    h.log.children.splice(1);
    h.st.unloaded.length = 0;
    h.msgs.splice(3, 1); // delete anchor m3 -> empty DOM, flush pending=[m1, m2]
    const delProm = h.st.handleDeleteMessage(async (id) => {
      h.log.children.find((c) => c.dataset.messageId === id)?.remove();
    }, "m3", {});
    await h.holdStarted;
    // Older m0 becomes visible and mounts into empty DOM while m2 is rendering
    h.msgs[0].visible = true;
    await h.st.handleUpdateMessage(async (m) => {
      h.log.append(h.makeLi(m.id));
      m.logged = true;
    }, h.msgs[0], {});
    h.releaseHold();
    await delProm;
    assert.deepEqual(
      h.log.children.map((c) => c.dataset.messageId),
      ["m0", "m1", "m2"],
      "m1 and m2 must mount in exact chronological order after m0 without being dropped"
    );
    assert.equal(h.msgs[1].logged, true);
    assert.equal(h.msgs[2].logged, true);
    assert.equal(h.st.anchorId, "m0", "anchorId must remain on oldest DOM message m0");
  }
});

test("Audit #5: createDragPreviewActorProxy preserves unbound constructor/statics while keeping #private field methods bound", async () => {
  const { patchDragCloneSyntheticActorReuse } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevConfig = globalThis.CONFIG;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    class FakeActor {
      static documentName = "Actor";
      static metadata = { label: "Actor" };
      static getHPColor(pct) { return `hp:${pct}`; }
      #secret = 42;
      constructor(name) { this.name = name; }
      getSecret() { return this.#secret; }
    }
    class FakeActorDelta {
      constructor(parent) { this.parent = parent; }
      _createSyntheticActor() { this.syntheticActor = new FakeActor("fresh"); }
      updateSource() {}
      updateSyntheticActor() {}
    }
    class FakeTokenDocument {
      constructor(id, srcActor = null) {
        this.id = id;
        this.actorLink = false;
        this.delta = new FakeActorDelta(this);
        if (srcActor) this.delta.syntheticActor = srcActor;
      }
      clone() {
        const cloned = new FakeTokenDocument(this.id);
        cloned.delta._createSyntheticActor();
        return cloned;
      }
    }
    class FakeToken {
      constructor(doc) { this.document = doc; }
      _initializeDragLeft() {
        this._previewDoc = this.document.clone();
      }
    }

    globalThis.CONFIG = {
      ActorDelta: { documentClass: FakeActorDelta },
      Token: { documentClass: FakeTokenDocument }
    };
    globalThis.foundry = {
      canvas: { placeables: { Token: FakeToken } },
      documents: { ActorDelta: FakeActorDelta, TokenDocument: FakeTokenDocument }
    };

    assert.equal(patchDragCloneSyntheticActorReuse(), true);

    const srcActor = new FakeActor("Goblin");
    const srcDoc = new FakeTokenDocument("tok1", srcActor);
    const tok = new FakeToken(srcDoc);
    tok._initializeDragLeft({});

    const previewDoc = tok._previewDoc;
    const proxy = previewDoc.delta.syntheticActor;
    assert.equal(proxy.token, previewDoc);
    assert.equal(proxy.parent, previewDoc.delta);
    assert.equal(proxy.isToken, true);
    assert.equal(proxy.constructor, FakeActor, "proxy.constructor must remain unbound FakeActor class");
    assert.equal(proxy.constructor.documentName, "Actor", "static documentName must remain accessible");
    assert.equal(proxy.constructor.metadata.label, "Actor", "static metadata must remain accessible");
    assert.equal(proxy.constructor.getHPColor(0.5), "hp:0.5", "static helper methods must remain accessible");
    assert.equal(proxy.getSecret(), 42, "instance methods reading #private fields must remain bound to target");
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.foundry = prevFoundry;
    globalThis.CONFIG = prevConfig;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("Audit #6: CanvasVisibility.testVisibility cache resolves canvas.level.elevation.base, keys on level.id, and guards non-finite elevation", async () => {
  const { patchCellVisibilityAndSweeps, resetCpuCaches } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    resetCpuCaches();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    let calls = 0;
    class FakeCanvasVisibility {
      testVisibility(point) {
        calls++;
        const p = Array.isArray(point) ? point[0] : point;
        const elev = p.elevation ?? globalThis.canvas?.level?.elevation?.base ?? 0;
        return elev >= 20;
      }
    }
    globalThis.foundry = { canvas: { groups: { CanvasVisibility: FakeCanvasVisibility } } };
    globalThis.canvas = { level: { id: "upper", elevation: { base: 20 } } };

    patchCellVisibilityAndSweeps();
    const vis = new FakeCanvasVisibility();

    // Implicit elevation (20 from canvas.level.elevation.base) must not collide with explicit elevation: 0
    assert.equal(vis.testVisibility({ x: 100, y: 100 }), true);
    assert.equal(calls, 1);
    assert.equal(vis.testVisibility({ x: 100, y: 100 }), true);
    assert.equal(calls, 1, "repeat implicit-elevation call on same level hits cache");

    assert.equal(vis.testVisibility({ x: 100, y: 100, elevation: 0 }), false);
    assert.equal(calls, 2, "explicit elevation: 0 must not collide with implicit level base elevation 20");

    // Switching level.id invalidates/isolates key even with same base elevation
    globalThis.canvas.level = { id: "upper-alt", elevation: { base: 20 } };
    assert.equal(vis.testVisibility({ x: 100, y: 100 }), true);
    assert.equal(calls, 3, "different canvas.level.id must not hit previous level cache entry");

    // Non-finite elevation must fall back cleanly to wrapped without throwing TypeError
    assert.doesNotThrow(() => vis.testVisibility({ x: 100, y: 100, elevation: "20" }));
    assert.doesNotThrow(() => vis.testVisibility({ x: 100, y: 100, elevation: NaN }));
    assert.equal(calls, 5, "non-finite elevations bypass cache and delegate to wrapped");
  } finally {
    resetCpuCaches();
    _resetWrapperRegistryForTests();
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("Audit #17: patchSharedVideoTokenPool guards VideoHelper#play({playing:false}), isolates mixed randomizeVideo concurrent draws, and attributes holders across concurrent tokens", async () => {
  const { patchSharedVideoTokenPool, _resetVideoPoolForTests } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevGame = globalThis.game;
  const prevCanvas = globalThis.canvas;
  const prevFoundry = globalThis.foundry;
  const prevPixi = globalThis.PIXI;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevVid = PERF_CONFIG.perfVideoCulling;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    _resetVideoPoolForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfVideoCulling = true;

    const baseVideoEl = { tagName: "VIDEO", duration: 4, src: "goblin.webm", getAttribute: () => "goblin.webm" };
    let cloneCalls = 0;
    let pauseCalls = 0;
    let stopCalls = 0;
    class FakeBaseTexture {
      constructor(vid) { this.resource = { source: vid }; this.destroyed = false; }
      destroy() { this.destroyed = true; }
    }
    class FakeTexture {
      constructor(base) { this.baseTexture = base; }
      destroy(destroyBase) { if (destroyBase) this.baseTexture?.destroy?.(); }
    }
    globalThis.PIXI = { Texture: FakeTexture };

    let releaseDrawBarrier = null;
    let drawBarrier = null;
    class FakeToken {
      constructor(doc) { this.document = doc; this.destroyed = false; }
      async _draw() {
        if (drawBarrier) await drawBarrier;
        this.texture = await videoHelper.cloneTexture(baseVideoEl);
      }
    }
    class FakeTile { async _draw() {} }
    class FakeVideoHelper {
      async cloneTexture() {
        cloneCalls++;
        const v = { tagName: "VIDEO", duration: 4, src: "goblin.webm", paused: false, ended: false, pause() {}, load() {}, play() { return Promise.resolve(); } };
        return new FakeTexture(new FakeBaseTexture(v));
      }
      async play(_video, opts = {}) {
        if (opts.playing === false) pauseCalls++;
      }
      stop() { stopCalls++; }
    }
    const videoHelper = new FakeVideoHelper();

    globalThis.game = { modules: new Map() };
    globalThis.foundry = {
      canvas: {
        placeables: { Token: FakeToken, Tile: FakeTile },
        getTexture: (src) => (src === "goblin.webm" ? { baseTexture: { resource: { source: baseVideoEl } } } : null)
      },
      helpers: { media: { VideoHelper: FakeVideoHelper } }
    };

    const makeDoc = (randomize) => ({
      texture: { src: "goblin.webm" },
      ring: { enabled: false },
      getFlag: (scope, key) => (scope === "core" && key === "randomizeVideo" ? randomize : undefined)
    });

    assert.equal(patchSharedVideoTokenPool(), true);

    // 1. Mixed randomizeVideo flags drawing concurrently must not misroute into the wrong pool
    drawBarrier = new Promise((r) => { releaseDrawBarrier = r; });
    const tSync = new FakeToken(makeDoc(false));
    const tFree = new FakeToken(makeDoc(true));
    globalThis.canvas = { tokens: { placeables: [] } };
    const pMixed = Promise.all([tSync._draw(), tFree._draw()]);
    releaseDrawBarrier();
    await pMixed;
    drawBarrier = null;
    assert.equal(cloneCalls, 2, "concurrent tokens with conflicting randomizeVideo flags must bypass pool to avoid misrouting");
    assert.notEqual(tSync.texture.baseTexture, tFree.texture.baseTexture);

    // 2. Concurrent tokens with matching flags share one entry, each is attributed in entry.holders,
    //    and VideoHelper#play({ playing: false }) must not pause the shared video while >1 holders are alive.
    _resetVideoPoolForTests();
    cloneCalls = 0;
    pauseCalls = 0;
    stopCalls = 0;
    assert.equal(patchSharedVideoTokenPool(), true);

    drawBarrier = new Promise((r) => { releaseDrawBarrier = r; });
    const t1 = new FakeToken(makeDoc(true));
    const t2 = new FakeToken(makeDoc(true));
    const t3 = new FakeToken(makeDoc(true));
    // Leave placeables empty so holder counting relies specifically on entry.holders attribution
    globalThis.canvas = { tokens: { placeables: [] } };
    const pSame = Promise.all([t1._draw(), t2._draw(), t3._draw()]);
    releaseDrawBarrier();
    await pSame;
    drawBarrier = null;

    assert.equal(cloneCalls, 1, "three concurrent tokens with matching flags share one decoder");
    assert.equal(t1.texture.baseTexture, t2.texture.baseTexture);
    assert.equal(t2.texture.baseTexture, t3.texture.baseTexture);

    const sharedVideo = t1.texture.baseTexture.resource.source;
    // Destroy t1: t2 and t3 must both be tracked in entry.holders (2 live holders remain)
    t1.destroyed = true;
    await videoHelper.play(sharedVideo, { playing: false });
    assert.equal(pauseCalls, 0, "VideoHelper#play({playing:false}) must not pause shared video while 2 holders live");
    videoHelper.stop(sharedVideo);
    assert.equal(stopCalls, 0, "VideoHelper#stop must see both t2 and t3 in entry.holders");

    // Destroy t2: only 1 live holder (t3) remains -> pausing must delegate to wrapped
    t2.destroyed = true;
    await videoHelper.play(sharedVideo, { playing: false });
    assert.equal(pauseCalls, 1, "VideoHelper#play({playing:false}) delegates to wrapped when <=1 live holder remains");
  } finally {
    _resetVideoPoolForTests();
    _resetWrapperRegistryForTests();
    globalThis.game = prevGame;
    globalThis.canvas = prevCanvas;
    globalThis.foundry = prevFoundry;
    globalThis.PIXI = prevPixi;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfVideoCulling = prevVid;
  }
});

test("Audit #23: PIXI.EventBoundary drag hitTest skip is isolated to canvas.stage boundary", async () => {
  const { patchDragAndMovement } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevPixi = globalThis.PIXI;
  const prevCanvas = globalThis.canvas;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevDrag = PERF_CONFIG.perfDragCoalesce;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfDragCoalesce = true;

    const mainStage = { name: "mainStage" };
    const secondaryStage = { name: "secondaryStage" };
    const mainHit = { name: "mainHit" };
    const secondaryHit = { name: "secondaryHit" };
    let mainHitCalls = 0;
    let secondaryHitCalls = 0;
    let reentrantSecondaryResult = null;

    class FakeEventBoundary {
      constructor(rootTarget, hitResult, onHit) {
        this.rootTarget = rootTarget;
        this._hitResult = hitResult;
        this._onHit = onHit;
      }
      hitTest() {
        this._onHit();
        return this._hitResult;
      }
      mapPointerMove(from) {
        if (from?.reentrantBoundary) {
          reentrantSecondaryResult = from.reentrantBoundary.hitTest(1, 2);
        }
        return this.hitTest(10, 20);
      }
    }
    class FakeToken {
      _onDragLeftMove() {}
      _updateDragDestination() {}
      _refreshRuler() {}
      _onDragLeftDrop() {}
      _addDragWaypoint() {}
      _onDragClickLeft() {}
      _removeDragWaypoint() {}
      _changeDragElevation() {}
      _finalizeDragLeft() {}
      _onDragLeftCancel() {}
    }

    globalThis.PIXI = { EventBoundary: FakeEventBoundary };
    globalThis.foundry = { canvas: { placeables: { Token: FakeToken } } };
    globalThis.canvas = { stage: mainStage, tokens: { _draggedToken: { id: "tok1" } } };

    patchDragAndMovement();

    const mainBoundary = new FakeEventBoundary(mainStage, mainHit, () => { mainHitCalls++; });
    const secondaryBoundary = new FakeEventBoundary(secondaryStage, secondaryHit, () => { secondaryHitCalls++; });

    // Main canvas boundary skips hitTest during drag and returns canvas.stage,
    // while any reentrant hitTest on a secondary boundary still executes normally.
    const mainRes = mainBoundary.mapPointerMove({ reentrantBoundary: secondaryBoundary });
    assert.equal(mainRes, mainStage, "main canvas boundary short-circuits hitTest to canvas.stage during drag");
    assert.equal(mainHitCalls, 0);
    assert.equal(reentrantSecondaryResult, secondaryHit, "reentrant secondary boundary hitTest must not be hijacked");
    assert.equal(secondaryHitCalls, 1);

    // Direct mapPointerMove on a secondary PIXI renderer must never return canvas.stage
    const secRes = secondaryBoundary.mapPointerMove({});
    assert.equal(secRes, secondaryHit, "secondary EventBoundary mapPointerMove must run its own hitTest");
    assert.equal(secondaryHitCalls, 2);
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.PIXI = prevPixi;
    globalThis.canvas = prevCanvas;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfDragCoalesce = prevDrag;
  }
});

test("Audit #24: attachTokenUiBatcher calls tok.sortChildren() when sortableChildren && sortDirty before inspecting children", async () => {
  const { attachTokenUiBatcher, detachTokenUiBatcher } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevCanvas = globalThis.canvas;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevBatch = PERF_CONFIG.perfTokenUiBatching;
  const prevCull = PERF_CONFIG.perfAutoCulling;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfTokenUiBatching = true;
    PERF_CONFIG.perfAutoCulling = false;

    const makeChild = (name, zIndex = 0) => ({
      name,
      zIndex,
      visible: true,
      renderable: true,
      worldAlpha: 1,
      destroyed: false,
      render() {}
    });

    const makeToken = (withCustomUnsorted = false) => {
      const bars = makeChild("bars", 10);
      const custom = withCustomUnsorted ? makeChild("customBadge", 5) : null;
      const children = custom ? [bars, custom] : [bars];
      const tok = {
        visible: true,
        renderable: true,
        worldAlpha: 1,
        destroyed: false,
        sortableChildren: true,
        sortDirty: true,
        bars,
        children,
        sortCalls: 0,
        fallbackRenderCalls: 0,
        sortChildren() {
          this.sortCalls++;
          this.children.sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));
          this.sortDirty = false;
        },
        render() {
          this.fallbackRenderCalls++;
        }
      };
      return tok;
    };

    const t0 = makeToken(true);  // after sortChildren(), customBadge(z:5) precedes bars(z:10) -> must fallback to tok.render()
    const t1 = makeToken(false);
    const t2 = makeToken(false);
    const t3 = makeToken(false);

    const objects = {
      visible: true,
      renderable: true,
      worldAlpha: 1,
      sortableChildren: false,
      sortDirty: false,
      children: [t0, t1, t2, t3],
      render() {}
    };

    globalThis.canvas = { tokens: { objects } };
    attachTokenUiBatcher();

    objects.render({ renderingToScreen: true });

    assert.equal(t0.sortCalls, 1, "token with sortableChildren && sortDirty must sortChildren() before batching");
    assert.equal(t0.sortDirty, false);
    assert.equal(t0.children[0].name, "customBadge");
    assert.equal(t0.fallbackRenderCalls, 1, "custom child sorted before bars must trigger vanilla tok.render fallback");
    assert.equal(t1.sortCalls, 1);
    assert.equal(t1.sortDirty, false);
    assert.equal(t1.fallbackRenderCalls, 0, "standard sortable token still batches after sortChildren()");
  } finally {
    detachTokenUiBatcher();
    _resetWrapperRegistryForTests();
    globalThis.canvas = prevCanvas;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfTokenUiBatching = prevBatch;
    PERF_CONFIG.perfAutoCulling = prevCull;
  }
});

test("Audit #25: TextEditor.enrichHTML bypasses cache for case-insensitive &reference[...], while still caching &amp; HTML entities", async () => {
  const { patchGeometryAndEnrichCaches, resetCpuCaches } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCache = PERF_CONFIG.perfEnrichCache;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    resetCpuCaches();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfEnrichCache = true;

    let calls = 0;
    const FakeTE = {
      async enrichHTML(content) {
        calls++;
        return `${content}#${calls}`;
      }
    };
    globalThis.foundry = {
      applications: { ux: { TextEditor: { implementation: FakeTE } } },
      canvas: { sources: {} }
    };

    patchGeometryAndEnrichCaches();

    const l1 = await FakeTE.enrichHTML("Target is &reference[prone]", {});
    const l2 = await FakeTE.enrichHTML("Target is &reference[prone]", {});
    assert.notEqual(l1, l2, "lowercase &reference[...] must bypass enrichHTML cache");

    const u1 = await FakeTE.enrichHTML("Target is &REFERENCE[blinded]", {});
    const u2 = await FakeTE.enrichHTML("Target is &REFERENCE[blinded]", {});
    assert.notEqual(u1, u2, "uppercase &REFERENCE[...] must bypass enrichHTML cache");

    const e1 = await FakeTE.enrichHTML("Safe &amp; plain @UUID[Actor.a1]{Hero}", {});
    const e2 = await FakeTE.enrichHTML("Safe &amp; plain @UUID[Actor.a1]{Hero}", {});
    assert.equal(e1, e2, "ordinary HTML entities like &amp; must still be cached");
    assert.equal(calls, 5);
  } finally {
    resetCpuCaches();
    _resetWrapperRegistryForTests();
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfEnrichCache = prevCache;
  }
});

test("Round 2 #1: fastIdentifySweepEdges calls levelEdges.identifyIntersections() BEFORE cloning edges so clones get fresh intersections", async () => {
  const { fastIdentifySweepEdges } = await import("../scripts/perf-cpu.mjs");

  const levelId = "lvl1";
  const edgeA = {
    id: "eA",
    type: "wall",
    a: { x: 0, y: 50 },
    b: { x: 100, y: 50 },
    bounds: { left: 0, right: 100, top: 50, bottom: 50 },
    intersections: {}
  };
  const edgeB = {
    id: "eB",
    type: "wall",
    a: { x: 50, y: 0 },
    b: { x: 50, y: 100 },
    bounds: { left: 50, right: 50, top: 0, bottom: 100 },
    intersections: {}
  };

  const levelEdges = new Map([["eA", edgeA], ["eB", edgeB]]);
  let identifyCalls = 0;
  levelEdges.identifyIntersections = () => {
    identifyCalls++;
    // Simulate Foundry v14 lazily computing crossing-wall intersections when #dirty === true
    edgeA.intersections = { [levelId]: [{ edge: edgeB, intersection: { x: 50, y: 50 } }] };
    edgeB.intersections = { [levelId]: [{ edge: edgeA, intersection: { x: 50, y: 50 } }] };
  };
  levelEdges.getEdges = () => new Set();

  const poly = {
    scene: {
      dimensions: { sceneRect: { left: 0, right: 1000, top: 0, bottom: 1000 } },
      initializeEdges() {}
    },
    level: { id: levelId, edges: levelEdges },
    config: { boundingBox: { left: -1, right: 1001, top: -1, bottom: 1001 } },
    _edgeTypes: { wall: { mode: 1 } },
    useInnerBounds: false,
    edges: new Set(),
    _testEdgeInclusion: () => true
  };

  const ok = fastIdentifySweepEdges(poly, Object.getPrototypeOf(edgeA), levelEdges.getEdges);
  assert.equal(ok, true);
  assert.equal(identifyCalls, 1);
  assert.equal(poly.edges.size, 2);

  for (const cloned of poly.edges) {
    const inters = cloned.intersections?.[levelId];
    assert.ok(Array.isArray(inters) && inters.length === 1, `cloned ${cloned.id} must receive freshly computed intersections`);
    assert.equal(inters[0].intersection.x, 50);
    assert.equal(inters[0].intersection.y, 50);
  }
});

test("Round 2 #3: staticSweepWrapper checks _globalGeomVer and _spatialGeomVer before exact-match skip so PointDarknessSource mutations re-run nearby PointLightSource#initialize", async () => {
  const { patchCellVisibilityAndSweeps, resetCpuCaches } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { _resetWrapperRegistryForTests } = await import("../scripts/wrapper.mjs");

  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    installSimpleLibWrapper();
    _resetWrapperRegistryForTests();
    resetCpuCaches();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    let nearInitCalls = 0;
    let farInitCalls = 0;
    class PointLightSource {
      constructor(x, y, radius, onInit) {
        this.x = x;
        this.y = y;
        this.radius = radius;
        this.active = true;
        this.shape = { points: [0, 0, 10, 0, 10, 10] };
        this.data = { x, y, dim: radius, bright: 0, walls: true, priority: 0 };
        this._onInit = onInit;
      }
      initialize() {
        this._onInit();
        return this;
      }
    }
    class PointDarknessSource {
      constructor(x, y, radius) {
        this.isDarkness = true;
        this.x = x;
        this.y = y;
        this.radius = radius;
        this.active = true;
        this.data = { x, y, dim: radius, bright: 0 };
      }
      initialize(data = {}) {
        if (data.x !== undefined) this.x = data.x;
        if (data.y !== undefined) this.y = data.y;
        return this;
      }
      _destroy() {}
    }

    const nearLight = new PointLightSource(100, 100, 200, () => { nearInitCalls++; });
    const farLight = new PointLightSource(5000, 5000, 200, () => { farInitCalls++; });
    const darkness = new PointDarknessSource(150, 100, 150);

    globalThis.foundry = {
      canvas: {
        sources: { PointLightSource, PointDarknessSource }
      }
    };
    globalThis.canvas = {
      effects: { lightSources: new Set([nearLight, farLight]) },
      environment: { darknessLevel: 0 },
      masks: { occlusion: { occludedSurfaces: new Set() } }
    };

    patchCellVisibilityAndSweeps();

    // Baseline initialize caches both lights
    nearLight.initialize({});
    farLight.initialize({});
    assert.equal(nearInitCalls, 1);
    assert.equal(farInitCalls, 1);

    // Identical repeat skips both lights
    nearLight.initialize({});
    farLight.initialize({});
    assert.equal(nearInitCalls, 1);
    assert.equal(farInitCalls, 1);

    // Preview/edge-less PointDarknessSource update overlapping nearLight bumps _spatialGeomVer
    // without touching _geometryVer or _edgeVer: nearLight MUST recompute, farLight MUST stay skipped!
    darkness.initialize({ x: 160, y: 100 });
    nearLight.initialize({});
    farLight.initialize({});
    assert.equal(nearInitCalls, 2, "nearby light must not early-skip when PointDarknessSource records overlapping spatial mutation");
    assert.equal(farInitCalls, 1, "distant light outside darkness bounds still skips via spatial fast-path");

    // Destroying the darkness source over nearLight must also invalidate nearLight (not skip)
    darkness._destroy();
    nearLight.initialize({});
    farLight.initialize({});
    assert.equal(nearInitCalls, 3, "nearby light must re-initialize after overlapping PointDarknessSource#_destroy");
    assert.equal(farInitCalls, 1, "distant light still skips after distant darkness destroy");
  } finally {
    resetCpuCaches();
    _resetWrapperRegistryForTests();
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});
