import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { installFoundryMocks } from "./helpers/foundry-mock.mjs";
import {
  PERF_CONFIG,
  activePatches,
  isChatlogPruneActive,
  isAgPerfCoreIdleFpsActive,
  getPerfStatus
} from "../scripts/perf-patcher.mjs";
import {
  createPanHoverDeferrer,
  setEnrichObserver,
  patchHealthEstimate,
  _resetHealthEstimatePatchForTests,
  patchFxMaster,
  sanitizeFxMasterCompositor,
  invalidateFxMasterIdleCache,
  _resetFxMasterPatchForTests,
  createVisTestPointsWrapper,
  pruneUnchangedTokenVisibility,
  shouldThrottleAnimInitializeSources
} from "../scripts/perf-cpu.mjs";
import {
  syncVideoTextureCulling,
  restoreCulledVideos
} from "../scripts/perf-gpu.mjs";
import {
  resolveCompactResidentZ,
  pyramidMethods
} from "../scripts/boundless-pyramid.mjs";
import { _resetWrapperRegistryForTests } from "../scripts/wrapper.mjs";
import {
  computeMaxFpsTarget,
  createHighFpsScheduler,
  installMaxFpsEngine,
  applyMaxFps,
  teardownMaxFps
} from "../scripts/perf-fps.mjs";
import {
  normalizeRenderOptions,
  isMergeableRenderOptions,
  selectRootSheetTargets,
  collectDnd5eAndTidySheetTargets,
  createSheetRenderMerger
} from "../scripts/perf-sheets.mjs";
import { ChatLogLimiterState } from "../scripts/perf-chat.mjs";
import { createWindowDragOptimizer } from "../scripts/perf-ui.mjs";
import {
  isAnimatedPngBuffer,
  detectConvertibleFormat,
  toWebpFileName,
  convertImageFileToWebp
} from "../scripts/perf-webp-upload.mjs";
import {
  unionIntervalLength,
  medianMs,
  withRulesDisabled,
  styleSheetLabel,
  BoundlessRenderProfiler
} from "../scripts/perf-diagnostics.mjs";

installFoundryMocks();

// ---------------------------------------------------------------------------
// 1. Smooth Pan/Zoom deferHover
// ---------------------------------------------------------------------------

test("panHoverDeferrer suppresses emulateMoveEvent during pan and fires once after settle", async () => {
  let triggered = 0;
  let deferred = 0;
  const view = { id: "view1" };
  const deferrer = createPanHoverDeferrer({
    isEnabled: () => true,
    restoreDelayMs: 25,
    getView: () => view,
    isCanvasReady: () => true,
    triggerEmulateMove: () => { triggered++; },
    onDefer: () => { deferred++; }
  });

  assert.equal(deferrer.shouldDefer(), false);
  deferrer.onPan();
  assert.equal(deferrer.isMoving(), true);
  assert.equal(deferrer.shouldDefer(), true);
  assert.equal(deferrer.shouldDefer(), true);
  assert.equal(deferred, 2);
  assert.equal(triggered, 0);

  await new Promise((r) => setTimeout(r, 45));
  assert.equal(deferrer.isMoving(), false);
  assert.equal(triggered, 1);
});

test("panHoverDeferrer does not defer while LMB is held and suppresses stale canvasTearDown", () => {
  let triggered = 0;
  let currentView = { id: "v1" };
  const deferrer = createPanHoverDeferrer({
    isEnabled: () => true,
    restoreDelayMs: 100,
    getView: () => currentView,
    isCanvasReady: () => true,
    triggerEmulateMove: () => { triggered++; }
  });

  // LMB held: pan should not engage defer
  deferrer.onPointerDown({ button: 0 });
  deferrer.onPan();
  assert.equal(deferrer.shouldDefer(), false);
  deferrer.onPointerUp({ button: 0 });

  // Pan without LMB, then teardown before settle -> no emulateMoveEvent
  deferrer.onPan();
  assert.equal(deferrer.shouldDefer(), true);
  deferrer.onTearDown();
  assert.equal(deferrer.isMoving(), false);
  assert.equal(triggered, 0);

  // Pan, then view replaced before pointerdown -> no emulateMoveEvent to stale canvas
  deferrer.onPan();
  currentView = { id: "v2" };
  deferrer.onPointerDown({ button: 2 });
  assert.equal(triggered, 0);
});

// ---------------------------------------------------------------------------
// 2. Custom Max FPS Cap & High-FPS Scheduler & AG Perf Core yield
// ---------------------------------------------------------------------------

test("computeMaxFpsTarget respects core ceiling and uncapped mode", () => {
  // Core 60 FPS with no custom cap
  assert.equal(computeMaxFpsTarget({ baseFps: 60, maxFps: 0 }), 60);

  // Never exceeds core baseFps even when custom maxFps is higher
  assert.equal(computeMaxFpsTarget({ baseFps: 60, maxFps: 144 }), 60);

  // Uncapped core (baseFps = 0) + custom 144 FPS cap
  assert.equal(computeMaxFpsTarget({ baseFps: 0, maxFps: 144 }), 144);

  // Uncapped core + no custom cap -> uncapped
  assert.equal(computeMaxFpsTarget({ baseFps: 0, maxFps: 0 }), 0);
});

test("createHighFpsScheduler paces >60 FPS fractionally and nudges PIXI _lastFrame", () => {
  const sched = createHighFpsScheduler();
  const ticker = { maxFPS: 120, lastTime: 1000, _lastFrame: 1000, _minElapsedMS: 8.333 };
  let runs = 0;
  const wrapped = function (now) {
    runs++;
    this.lastTime = now;
    this._lastFrame = now;
    return now;
  };

  // Too early (4ms after 1000ms at 120Hz = 8.333ms interval) -> skipped
  sched.step(ticker, wrapped, 1004);
  assert.equal(runs, 0);

  // At 1008.4ms -> due! Even though (1008.4 - 1000) | 0 === 8 < 8.333, scheduler nudges _lastFrame before calling wrapped
  let seenLastFrame = null;
  const wrappedInspect = function (now) {
    seenLastFrame = this._lastFrame;
    return wrapped.call(this, now);
  };
  sched.step(ticker, wrappedInspect, 1008.4);
  assert.equal(runs, 1);
  assert.ok(seenLastFrame <= 1008.4 - 9);
});

test("isAgPerfCoreIdleFpsActive and isChatlogPruneActive detect active conflicting modules accurately", () => {
  const savedModules = game.modules;
  const savedSettings = game.settings;
  try {
    const modMap = new Map();
    const settingVals = new Map();
    game.modules = modMap;
    game.settings = {
      get: (mod, key) => settingVals.get(`${mod}.${key}`)
    };

    assert.equal(isAgPerfCoreIdleFpsActive(), false);
    assert.equal(isChatlogPruneActive(), false);

    modMap.set("ag-perf-core", { active: true });
    settingVals.set("ag-perf-core.idleFpsLimiter", false);
    assert.equal(isAgPerfCoreIdleFpsActive(), false);

    settingVals.set("ag-perf-core.idleFpsLimiter", true);
    assert.equal(isAgPerfCoreIdleFpsActive(), true);

    modMap.set("chatlog-prune", { active: true });
    settingVals.set("chatlog-prune.enabled", false);
    assert.equal(isChatlogPruneActive(), false);

    settingVals.set("chatlog-prune.enabled", true);
    assert.equal(isChatlogPruneActive(), true);
    assert.equal(getPerfStatus().conflicts.chatlogPrune, true);
  } finally {
    game.modules = savedModules;
    game.settings = savedSettings;
  }
});

// ---------------------------------------------------------------------------
// 3. Sheet Render Coalescing & Minimized Defer
// ---------------------------------------------------------------------------

test("selectRootSheetTargets deduplicates and excludes subclasses without touching ApplicationV2", () => {
  class AppV2 { render() {} }
  class BaseActorSheet extends AppV2 {}
  class CharacterActorSheet extends BaseActorSheet {}
  class ItemSheet5e extends AppV2 {}
  class ContainerSheet extends ItemSheet5e {}
  class TidyCharSheet extends AppV2 {}

  const root = {
    dnd5e: {
      applications: {
        actor: { BaseActorSheet, MultiActorSheet: CharacterActorSheet },
        item: { ItemSheet5e, ContainerSheet }
      }
    },
    CONFIG: {
      TIDY5E: {
        applications: {
          actor: { TidyCharSheet, DupChar: TidyCharSheet },
          item: {}
        }
      }
    }
  };

  const targets = collectDnd5eAndTidySheetTargets(root);
  const paths = targets.map((t) => t.path);
  assert.deepEqual(paths, [
    "dnd5e.applications.actor.BaseActorSheet",
    "dnd5e.applications.item.ItemSheet5e",
    "CONFIG.TIDY5E.applications.actor.TidyCharSheet"
  ]);
  assert.equal(targets.some((t) => t.cls === AppV2), false);

  // Explicit check with selectRootSheetTargets
  const direct = selectRootSheetTargets([
    { path: "child", cls: CharacterActorSheet },
    { path: "parent", cls: BaseActorSheet }
  ]);
  assert.deepEqual(direct.map((t) => t.path), ["parent"]);
});

test("isMergeableRenderOptions filters force, parts, position, unknown keys, and non-tidy updateUser", () => {
  assert.equal(isMergeableRenderOptions(normalizeRenderOptions({}, {})), true);
  assert.equal(isMergeableRenderOptions(normalizeRenderOptions({ renderContext: "updateItem" })), true);
  assert.equal(isMergeableRenderOptions(normalizeRenderOptions({ tidy: { soft: true } })), true);
  assert.equal(isMergeableRenderOptions(normalizeRenderOptions(true, {})), false);
  assert.equal(isMergeableRenderOptions(normalizeRenderOptions({ force: true })), false);
  assert.equal(isMergeableRenderOptions(normalizeRenderOptions({ parts: ["inventory"] })), false);
  assert.equal(isMergeableRenderOptions(normalizeRenderOptions({ position: { left: 10 } })), false);
  assert.equal(isMergeableRenderOptions(normalizeRenderOptions({ tidy: { soft: true, other: 1 } })), false);
  assert.equal(isMergeableRenderOptions(normalizeRenderOptions({ renderContext: "updateUser", renderData: {} })), false);
  assert.equal(
    isMergeableRenderOptions(normalizeRenderOptions({ renderContext: "updateUser", renderData: { flags: { "tidy5e-sheet": {} } } })),
    true
  );
});

test("createSheetRenderMerger coalesces in-flight bursts, preserves soft iff all soft, and defers minimized sheets", async () => {
  let mergedCount = 0;
  let deferredCount = 0;
  const merger = createSheetRenderMerger({
    isEnabled: () => true,
    shouldDeferMinimized: () => true,
    onMerged: () => { mergedCount++; },
    onDeferred: () => { deferredCount++; }
  });

  const calls = [];
  const resolvers = [];
  const sheet = {
    rendered: true,
    minimized: false,
    render(options = {}, extra = {}) {
      return merger.render(this, (o, e) => {
        calls.push([o, e]);
        return new Promise((resolve) => resolvers.push(() => resolve(this)));
      }, options, extra);
    }
  };

  // Start first render
  const p1 = sheet.render({ renderContext: "updateActor" });
  // Burst of 3 renders while #1 is in flight: 2 soft + 1 non-soft -> final merged must NOT be soft
  const p2 = sheet.render({ renderContext: "updateItem", tidy: { soft: true } });
  const p3 = sheet.render({ renderContext: "updateActiveEffect", tidy: { soft: true } });
  const p4 = sheet.render({ renderContext: "updateActor" });

  assert.equal(calls.length, 1);
  assert.equal(mergedCount, 3);
  assert.equal(p2, p3);
  assert.equal(p3, p4);

  // Finish #1 -> triggers exactly 1 merged trailing render
  resolvers.shift()();
  await p1;
  assert.equal(calls.length, 2);
  assert.equal(calls[1][0].renderContext, "boundlessMergedRender");
  assert.equal(calls[1][0].tidy, undefined);

  // Finish merged render -> resolves p2/p3/p4
  resolvers.shift()();
  const res = await Promise.all([p2, p3, p4]);
  assert.deepEqual(res, [sheet, sheet, sheet]);

  // All-soft burst preserves tidy.soft = true
  const ps1 = sheet.render({ tidy: { soft: true } });
  const ps2 = sheet.render({ tidy: { soft: true } });
  const ps3 = sheet.render({ tidy: { soft: true } });
  resolvers.shift()();
  await ps1;
  assert.deepEqual(calls[3][0], { renderContext: "boundlessMergedRender", tidy: { soft: true } });
  resolvers.shift()();
  await Promise.all([ps2, ps3]);

  // Minimized sheet defers until maximize
  sheet.minimized = true;
  const pm = await sheet.render({ renderContext: "updateActor" });
  assert.equal(pm, sheet);
  assert.equal(deferredCount, 1);
  assert.equal(calls.length, 4);

  sheet.minimized = false;
  merger.onMaximize(sheet);
  assert.equal(calls.length, 5);
  resolvers.shift()();
  await Promise.resolve();
  await Promise.resolve();

  // Minimizing while a render is in flight turns pending into dirty instead of rendering minimized
  const pm1 = sheet.render({ renderContext: "updateActor" });
  const pm2 = sheet.render({ renderContext: "updateItem" });
  sheet.minimized = true;
  resolvers.shift()();
  await Promise.all([pm1, pm2]);
  assert.equal(calls.length, 6);

  // settleAll renders deferred open sheets when feature is disabled
  sheet.minimized = false;
  merger.settleAll();
  assert.equal(calls.length, 7);
  resolvers.shift()();
  await Promise.resolve();
  await Promise.resolve();

  // Closing with pending render resolves pending cleanly instead of hanging
  const pc1 = sheet.render();
  const pc2 = sheet.render();
  merger.onClose(sheet);
  sheet.rendered = false;
  resolvers.shift()();
  const [rc1, rc2] = await Promise.all([pc1, pc2]);
  assert.equal(rc1, sheet);
  assert.equal(rc2, sheet);
});

// ---------------------------------------------------------------------------
// 4. Lazy Chat DOM Limiter
// ---------------------------------------------------------------------------

function createMockChatDom(messageIds) {
  const children = [];
  const log = {
    children,
    prepend(...els) {
      for (let i = els.length - 1; i >= 0; i--) {
        els[i].parent = log;
        els[i].isConnected = true;
        children.unshift(els[i]);
      }
    }
  };
  const makeEl = (id, idx) => {
    const el = {
      dataset: { messageId: id },
      hidden: false,
      isConnected: true,
      parent: log,
      _top: idx * 50,
      toggleAttribute(attr, force) {
        if (attr === "hidden") this.hidden = force === undefined ? !this.hidden : Boolean(force);
      },
      removeAttribute(attr) {
        if (attr === "hidden") this.hidden = false;
      },
      remove() {
        const i = children.indexOf(this);
        if (i >= 0) children.splice(i, 1);
        this.isConnected = false;
      },
      after(...els) {
        const i = children.indexOf(this);
        if (i < 0) return;
        for (const e of els) {
          e.parent = log;
          e.isConnected = true;
        }
        children.splice(i + 1, 0, ...els);
      },
      get nextElementSibling() {
        const i = children.indexOf(this);
        return i >= 0 ? (children[i + 1] ?? null) : null;
      },
      getBoundingClientRect() {
        const i = children.indexOf(this);
        const top = (i >= 0 ? i : 0) * 50 - scroller.scrollTop;
        return { top, bottom: top + 50 };
      }
    };
    return el;
  };

  for (let i = 0; i < messageIds.length; i++) {
    children.push(makeEl(messageIds[i], i));
  }

  const scroller = {
    scrollTop: 5000,
    clientHeight: 200,
    querySelector: (sel) => (sel === ".chat-log" ? log : null),
    getBoundingClientRect: () => ({ top: 0, bottom: 200 }),
    addEventListener() {},
    removeEventListener() {}
  };

  return { scroller, log, makeEl };
}

test("ChatLogLimiterState trims excess DOM messages with hidden anchor and restores on scroll/disable", async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `m${i + 1}`);
  const msgMap = new Map(ids.map((id) => [id, { id, visible: true, logged: true }]));
  const messages = {
    get: (id) => msgMap.get(id),
    contents: [...msgMap.values()]
  };

  const { scroller, log, makeEl } = createMockChatDom(ids);
  class FakeChatLog {
    rendered = true;
    isAtBottom = true;
    isPopout = false;
    element = { querySelector: (sel) => (sel === ".chat-scroll" ? scroller : null) };
    static async renderMessage(msg) {
      return makeEl(msg.id, 0);
    }
  }
  const app = new FakeChatLog();

  let unloadedStat = 0;
  let restoredStat = 0;
  const state = new ChatLogLimiterState(
    app,
    scroller,
    () => ({ enabled: true, keepMessages: 5, loadOnScroll: true }),
    {
      getMessages: () => messages,
      onUnloaded: (n) => { unloadedStat += n; },
      onRestored: (n) => { restoredStat += n; }
    }
  );

  // Not at bottom -> should NOT trim when loadOnScroll is true
  app.isAtBottom = false;
  assert.equal(state.trim(), 0);

  // At bottom -> keeps anchor (m1, hidden) + 5 newest (m8..m12), unloads m2..m7 (6 messages)
  app.isAtBottom = true;
  const trimmed = state.trim();
  assert.equal(trimmed, 6);
  assert.equal(unloadedStat, 6);
  assert.equal(state.anchorId, "m1");
  assert.equal(log.children[0].dataset.messageId, "m1");
  assert.equal(log.children[0].hidden, true);
  assert.deepEqual(state.unloaded, ["m2", "m3", "m4", "m5", "m6", "m7"]);
  assert.equal(msgMap.get("m2").logged, false);
  assert.equal(msgMap.get("m12").logged, true);

  // Scrolling up triggers renderBatch(3) -> restores m5, m6, m7 without calling core wrapped
  let coreBatchCalled = 0;
  await state.handleRenderBatch(() => { coreBatchCalled++; }, 3);
  assert.equal(coreBatchCalled, 0);
  assert.equal(restoredStat, 3);
  assert.deepEqual(state.unloaded, ["m2", "m3", "m4"]);
  assert.equal(log.children[0].hidden, true);
  assert.equal(msgMap.get("m7").logged, true);

  // Deleting an unloaded message forgets it without calling core wrapped
  let coreDeleteCalled = 0;
  await state.handleDeleteMessage(() => { coreDeleteCalled++; }, "m3", {});
  assert.equal(coreDeleteCalled, 0);
  assert.deepEqual(state.unloaded, ["m2", "m4"]);

  // Deleting anchor promotes m2 to new anchor before delegating to core wrapped
  await state.handleDeleteMessage((id) => {
    coreDeleteCalled++;
    const idx = log.children.findIndex((c) => c.dataset.messageId === id);
    if (idx >= 0) log.children.splice(idx, 1);
  }, "m1", {});
  assert.equal(coreDeleteCalled, 1);
  assert.equal(state.anchorId, "m2");
  assert.deepEqual(state.unloaded, ["m4"]);

  // Disabling with restore=true restores remaining unloaded messages and unhides anchor
  await state.destroy({ restore: true });
  assert.deepEqual(state.unloaded, []);
  assert.equal(log.children[0].dataset.messageId, "m2");
  assert.equal(log.children[0].hidden, false);
});

// ---------------------------------------------------------------------------
// 5. Window Drag & Resize Optimizer
// ---------------------------------------------------------------------------

test("createWindowDragOptimizer toggles drag/resize classes and ignores header buttons", () => {
  const listeners = new Map();
  const makeTarget = (matches) => ({
    closest: (sel) => matches[sel] ?? null
  });
  const classSet = new Set();
  const appEl = {
    classList: {
      add: (...c) => c.forEach((x) => classSet.add(x)),
      remove: (...c) => c.forEach((x) => classSet.delete(x))
    }
  };
  const doc = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    querySelectorAll: () => []
  };
  const win = { addEventListener() {}, removeEventListener() {} };

  let hideContent = true;
  const opt = createWindowDragOptimizer({
    doc,
    win,
    isEnabled: () => true,
    shouldHideContent: () => hideContent,
    safetyTimeoutMs: 5000
  });
  opt.attach();

  // Click on header button -> ignored
  const btnTarget = makeTarget({
    ".window-header": { closest: () => appEl },
    "button, a, [data-action], input, select": {}
  });
  opt.onPointerDown({ target: btnTarget });
  assert.equal(classSet.size, 0);

  // Drag on header -> adds dragging + hide-content
  const headerTarget = makeTarget({
    ".window-header": { closest: () => appEl }
  });
  opt.onPointerDown({ target: headerTarget });
  assert.equal(classSet.has("boundless-dragging"), true);
  assert.equal(classSet.has("boundless-hide-content"), true);
  assert.equal(opt.activeCount(), 1);

  // Pointer up -> clears classes
  for (const fn of [...(listeners.get("pointerup") ?? [])]) fn();
  assert.equal(classSet.size, 0);
  assert.equal(opt.activeCount(), 0);

  // Resize handle with hideContent=false -> only resizing class
  hideContent = false;
  const resizeTarget = makeTarget({
    ".window-resize-handle, .window-resizable-handle, .resize-handle": { closest: () => appEl }
  });
  opt.onPointerDown({ target: resizeTarget });
  assert.equal(classSet.has("boundless-resizing"), true);
  assert.equal(classSet.has("boundless-hide-content"), false);

  opt.detach();
  assert.equal(classSet.size, 0);
});

// ---------------------------------------------------------------------------
// 6. WebP Upload & APNG Detection
// ---------------------------------------------------------------------------

function makePngBuffer(chunks) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  let total = sig.length;
  for (const c of chunks) total += 12 + c.dataLen;
  const buf = new ArrayBuffer(total);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  bytes.set(sig, 0);
  let off = 8;
  for (const c of chunks) {
    view.setUint32(off, c.lengthOverride ?? c.dataLen);
    for (let i = 0; i < 4; i++) view.setUint8(off + 4 + i, c.type.charCodeAt(i));
    off += 12 + c.dataLen;
  }
  return buf;
}

test("isAnimatedPngBuffer detects APNG acTL and safely handles static/corrupt PNGs", () => {
  const staticPng = makePngBuffer([{ type: "IHDR", dataLen: 13 }, { type: "IDAT", dataLen: 8 }]);
  const apng = makePngBuffer([{ type: "IHDR", dataLen: 13 }, { type: "acTL", dataLen: 8 }, { type: "IDAT", dataLen: 8 }]);
  const corruptOverflow = makePngBuffer([{ type: "IHDR", dataLen: 13, lengthOverride: 0xffffffff }]);

  assert.equal(isAnimatedPngBuffer(staticPng), false);
  assert.equal(isAnimatedPngBuffer(apng), true);
  assert.equal(isAnimatedPngBuffer(corruptOverflow), false);
  assert.equal(isAnimatedPngBuffer(new Uint8Array([1, 2, 3])), false);
});

test("convertImageFileToWebp converts eligible files and skips APNG, small, webp, or larger outputs", async () => {
  assert.equal(detectConvertibleFormat({ name: "map.png", type: "image/png" }), "png");
  assert.equal(detectConvertibleFormat({ name: "map.jpg", type: "image/jpeg" }), "jpeg");
  assert.equal(detectConvertibleFormat({ name: "map.webp", type: "image/webp" }), null);
  assert.equal(toWebpFileName("castle.room.PNG"), "castle.room.webp");

  const staticPngBuf = makePngBuffer([{ type: "IHDR", dataLen: 13 }, { type: "IDAT", dataLen: 8 }]);
  const apngBuf = makePngBuffer([{ type: "IHDR", dataLen: 13 }, { type: "acTL", dataLen: 8 }, { type: "IDAT", dataLen: 8 }]);

  const makeFakeFile = (name, type, size, buf) => ({
    name,
    type,
    size,
    lastModified: 12345,
    arrayBuffer: async () => buf
  });

  // Too small -> null
  const small = await convertImageFileToWebp(
    makeFakeFile("tiny.png", "image/png", 50 * 1024, staticPngBuf),
    { _allowFileLike: true, minSizeKb: 100, encode: async () => ({ type: "image/webp", size: 1000 }) }
  );
  assert.equal(small, null);

  // APNG -> null
  const anim = await convertImageFileToWebp(
    makeFakeFile("anim.png", "image/png", 200 * 1024, apngBuf),
    { _allowFileLike: true, minSizeKb: 100, encode: async () => ({ type: "image/webp", size: 1000 }) }
  );
  assert.equal(anim, null);

  // Output not smaller -> null
  const notSmaller = await convertImageFileToWebp(
    makeFakeFile("big.jpg", "image/jpeg", 150 * 1024, new ArrayBuffer(10)),
    { _allowFileLike: true, minSizeKb: 100, encode: async () => ({ type: "image/webp", size: 160 * 1024 }) }
  );
  assert.equal(notSmaller, null);

  // Valid smaller WebP -> converted
  const converted = await convertImageFileToWebp(
    makeFakeFile("photo.jpeg", "image/jpeg", 300 * 1024, new ArrayBuffer(10)),
    { _allowFileLike: true, minSizeKb: 100, encode: async () => new Blob([new Uint8Array(90 * 1024)], { type: "image/webp" }) }
  );
  assert.ok(converted);
  assert.equal(converted.name, "photo.webp");
  assert.equal(converted.type, "image/webp");
  assert.equal(converted.size, 90 * 1024);
});

// ---------------------------------------------------------------------------
// 8. Diagnostics Suite (unionIntervalLength, withRulesDisabled, Profiler)
// ---------------------------------------------------------------------------

test("diagnostics helpers compute unionIntervalLength, medianMs, styleSheetLabel, and restore CSS rules on throw", () => {
  assert.equal(unionIntervalLength([]), 0);
  assert.equal(unionIntervalLength([[10, 20], [15, 30], [12, 18], [40, 50]]), 30);
  assert.equal(medianMs([10, 2, 5]), 5);
  assert.equal(styleSheetLabel("https://host/modules/boundless/styles/boundless.css?v=1"), "modules/boundless/.../boundless.css");
  assert.equal(styleSheetLabel(null, "custom-id"), "<style>#custom-id");

  const rules = [{ selectorText: ".a" }, { selectorText: ".b > span" }];
  assert.throws(() => {
    withRulesDisabled(rules, () => {
      assert.equal(rules[0].selectorText, ":not(*)");
      assert.equal(rules[1].selectorText, ":not(*)");
      throw new Error("boom");
    });
  }, /boom/);
  assert.equal(rules[0].selectorText, ".a");
  assert.equal(rules[1].selectorText, ".b > span");
});

test("BoundlessRenderProfiler reuses setEnrichObserver when TextEditor.enrichHTML is already wrapped", () => {
  const registered = [];
  const unregistered = [];
  const prevLibWrapper = globalThis.libWrapper;
  globalThis.libWrapper = {
    register(_mod, target) { registered.push(target); },
    unregister(_mod, target) { unregistered.push(target); }
  };

  activePatches.set("foundry.applications.ux.TextEditor.enrichHTML", { via: "libWrapper", active: true });
  const profiler = new BoundlessRenderProfiler();
  try {
    profiler.start({ threshold: 9999 });
    assert.equal(registered.includes("foundry.applications.ux.TextEditor.enrichHTML"), false);
    assert.equal(registered.includes("Hooks.callAll"), true);

    profiler.stop();
    assert.equal(profiler.active, false);
    assert.equal(unregistered.includes("Hooks.callAll"), true);
  } finally {
    setEnrichObserver(null);
    activePatches.delete("foundry.applications.ux.TextEditor.enrichHTML");
    globalThis.libWrapper = prevLibWrapper;
  }
});

// ---------------------------------------------------------------------------
// 9. Localization Parity & UI Typography Rules
// ---------------------------------------------------------------------------

test("lang/en.json and lang/ru.json have identical keys and new strings follow UI typography rules", () => {
  const en = JSON.parse(fs.readFileSync(path.resolve("lang/en.json"), "utf8"));
  const ru = JSON.parse(fs.readFileSync(path.resolve("lang/ru.json"), "utf8"));

  const flatten = (obj, prefix = "") => {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === "object") Object.assign(out, flatten(v, key));
      else out[key] = v;
    }
    return out;
  };

  const enFlat = flatten(en);
  const ruFlat = flatten(ru);
  assert.deepEqual(Object.keys(enFlat).sort(), Object.keys(ruFlat).sort());

  const newKeyPrefixes = [
    "BOUNDLESS.Perf.AdaptiveFps",
    "BOUNDLESS.Perf.MaxFps",
    "BOUNDLESS.Perf.SheetRenderMerge",
    "BOUNDLESS.Perf.LazyChat",
    "BOUNDLESS.Perf.DragResize",
    "BOUNDLESS.Perf.ReduceUiEffects",
    "BOUNDLESS.Perf.Webp",
    "BOUNDLESS.WallOpt."
  ];

  const forbidden = /[—–:()]/;
  for (const [lang, flat] of [["en", enFlat], ["ru", ruFlat]]) {
    for (const [key, val] of Object.entries(flat)) {
      if (newKeyPrefixes.some((p) => key.startsWith(p))) {
        assert.equal(
          forbidden.test(val),
          false,
          `Forbidden UI punctuation in ${lang} ${key}: "${val}"`
        );
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 10. Regression Tests for Edge Cases & Contracts
// ---------------------------------------------------------------------------

test("ChatLogLimiterState resets anchor when deleted with empty unloaded, skips invisible on promote, and catches single-unloaded range", async () => {
  const ids = Array.from({ length: 8 }, (_, i) => `m${i + 1}`);
  const msgMap = new Map(ids.map((id) => [id, { id, visible: true, logged: true }]));
  const messages = {
    get: (id) => msgMap.get(id),
    contents: [...msgMap.values()]
  };
  const { scroller, log, makeEl } = createMockChatDom(ids);
  class FakeChatLog {
    rendered = true;
    isAtBottom = true;
    isPopout = false;
    element = { querySelector: (sel) => (sel === ".chat-scroll" ? scroller : null) };
    static async renderMessage(msg) { return makeEl(msg.id, 0); }
  }
  const app = new FakeChatLog();
  const state = new ChatLogLimiterState(
    app,
    scroller,
    () => ({ enabled: true, keepMessages: 5, loadOnScroll: true }),
    { getMessages: () => messages, onUnloaded() {}, onRestored() {} }
  );

  // Trim -> anchor=m1, unloaded=[m2, m3], visible=[m4..m8]
  assert.equal(state.trim(), 2);
  assert.equal(state.anchorId, "m1");
  assert.deepEqual(state.unloaded, ["m2", "m3"]);

  // Make m2 invisible, then delete anchor m1 -> must skip invisible m2 and promote m3!
  msgMap.get("m2").visible = false;
  await state.handleDeleteMessage((id) => {
    const idx = log.children.findIndex((c) => c.dataset.messageId === id);
    if (idx >= 0) log.children.splice(idx, 1);
  }, "m1", {});
  assert.equal(state.anchorId, "m3");
  assert.deepEqual(state.unloaded, []);
  assert.equal(log.children[0].dataset.messageId, "m3");
  assert.equal(log.children[0].hidden, false);

  // Now delete anchor m3 while unloaded is empty -> anchorId resets to null, next trim selects m4 as new anchor
  await state.handleDeleteMessage((id) => {
    const idx = log.children.findIndex((c) => c.dataset.messageId === id);
    if (idx >= 0) log.children.splice(idx, 1);
  }, "m3", {});
  assert.equal(state.anchorId, null);

  // Push two more messages so trim runs -> m4 must become the hidden anchor, NOT be removed
  for (const id of ["m9", "m10"]) {
    const msg = { id, visible: true, logged: true };
    msgMap.set(id, msg);
    messages.contents.push(msg);
    log.children.push(makeEl(id, log.children.length));
  }
  assert.equal(state.trim(), 1); // m4 anchor (hidden), m5 unloaded, m6..m10 kept
  assert.equal(state.anchorId, "m4");
  assert.equal(log.children[0].dataset.messageId, "m4");
  assert.equal(log.children[0].hidden, true);
  assert.deepEqual(state.unloaded, ["m5"]);

  // A previously hidden message between anchor m4 and single unloaded m5 becomes visible (cloned object with same id)
  const hiddenBetween = { id: "m4b", visible: true, logged: false };
  msgMap.set("m4b", hiddenBetween);
  const m5Idx = messages.contents.findIndex((m) => m.id === "m5");
  messages.contents.splice(m5Idx, 0, hiddenBetween);

  let coreUpdateCalled = 0;
  await state.handleUpdateMessage(() => { coreUpdateCalled++; }, { id: "m4b", visible: true }, {});
  assert.equal(coreUpdateCalled, 0);
  assert.deepEqual(state.unloaded, ["m4b", "m5"]);
});

test("normalizeRenderOptions merges object options with extra (_options) for Tidy5e updateUser and parts", () => {
  const nonTidyUpdateUser = normalizeRenderOptions({}, { renderContext: "updateUser", renderData: {} });
  assert.equal(nonTidyUpdateUser.renderContext, "updateUser");
  assert.equal(isMergeableRenderOptions(nonTidyUpdateUser), false);

  const tidyUpdateUser = normalizeRenderOptions({}, { renderContext: "updateUser", renderData: { flags: { "tidy5e-sheet": { x: 1 } } } });
  assert.equal(isMergeableRenderOptions(tidyUpdateUser), true);

  const extraParts = normalizeRenderOptions({}, { parts: ["header"] });
  assert.equal(isMergeableRenderOptions(extraParts), false);
});

test("perf-fps applies custom perfMaxFps cleanly and leaves ticker untouched when 0", () => {
  const savedMax = PERF_CONFIG.perfMaxFps;
  const savedEnabled = PERF_CONFIG.perfEnabled;
  const savedCanvas = globalThis.canvas;

  try {
    const ticker = {
      maxFPS: 0,
      lastTime: 1000,
      _lastFrame: 980,
      _minElapsedMS: 8.333
    };
    globalThis.canvas = {
      app: { ticker },
      performance: { fps: 0 }
    };

    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfMaxFps = 0;

    installMaxFpsEngine();
    assert.equal(ticker.maxFPS, 0);

    PERF_CONFIG.perfMaxFps = 144;
    applyMaxFps();
    assert.equal(ticker.maxFPS, 144);

    // Lowering perfMaxFps to 60 resets _lastFrame to lastTime
    PERF_CONFIG.perfMaxFps = 60;
    applyMaxFps();
    assert.equal(ticker.maxFPS, 60);

    teardownMaxFps();
    assert.equal(ticker.maxFPS, 0);
  } finally {
    teardownMaxFps();
    PERF_CONFIG.perfMaxFps = savedMax;
    PERF_CONFIG.perfEnabled = savedEnabled;
    globalThis.canvas = savedCanvas;
  }
});

test("createWindowDragOptimizer ignores non-primary mouse buttons (RMB/MMB)", () => {
  const classSet = new Set();
  const appEl = {
    classList: {
      add: (...c) => c.forEach((x) => classSet.add(x)),
      remove: (...c) => c.forEach((x) => classSet.delete(x))
    }
  };
  const headerTarget = { closest: (sel) => (sel === ".window-header" ? { closest: () => appEl } : null) };
  const opt = createWindowDragOptimizer({
    doc: { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [] },
    win: { addEventListener() {}, removeEventListener() {} },
    isEnabled: () => true,
    shouldHideContent: () => true
  });

  opt.onPointerDown({ button: 2, target: headerTarget });
  opt.onPointerDown({ button: 1, target: headerTarget });
  assert.equal(classSet.size, 0);
  assert.equal(opt.activeCount(), 0);

  opt.onPointerDown({ button: 0, target: headerTarget });
  assert.equal(classSet.has("boundless-dragging"), true);
  opt.clearAll();
});

test("detectConvertibleFormat skips renamed WebP, toWebpFileName handles dotfile, and APNG scan uses header slice", async () => {
  assert.equal(detectConvertibleFormat({ name: "renamed.png", type: "image/webp" }), null);
  assert.equal(toWebpFileName(".png"), "image.webp");

  const staticPngBuf = makePngBuffer([{ type: "IHDR", dataLen: 13 }, { type: "IDAT", dataLen: 8 }]);
  let fullReadCalls = 0;
  let sliceCalls = 0;
  const bigPng = {
    name: "huge-map.png",
    type: "image/png",
    size: 5 * 1024 * 1024,
    lastModified: 1,
    slice(start, end) {
      sliceCalls++;
      return { arrayBuffer: async () => staticPngBuf.slice(start, end) };
    },
    async arrayBuffer() {
      fullReadCalls++;
      return staticPngBuf;
    }
  };
  const converted = await convertImageFileToWebp(bigPng, {
    _allowFileLike: true,
    minSizeKb: 100,
    encode: async () => new Blob([new Uint8Array(50 * 1024)], { type: "image/webp" })
  });
  assert.ok(converted);
  assert.equal(sliceCalls, 1);
  assert.equal(fullReadCalls, 0);
});

test("BoundlessRenderProfiler Hooks.callAll wrapper returns true like Foundry core", async () => {
  const prevLibWrapper = globalThis.libWrapper;
  const prevCallAll = Hooks.callAll;
  const prevEvents = Hooks.events;
  const prevApps = foundry.applications;
  const wrappers = new Map();

  globalThis.libWrapper = {
    register(_mod, target, fn) { wrappers.set(target, fn); },
    unregister(_mod, target) { wrappers.delete(target); }
  };
  Hooks.events = { testHook: [{ hook: "testHook", id: 1, fn: () => {}, once: false }] };
  class MockAppV2 {
    static RENDER_STATES = { NONE: -1 };
    render() { return Promise.resolve(this); }
  }
  foundry.applications = { ...(prevApps ?? {}), api: { ...(prevApps?.api ?? {}), ApplicationV2: MockAppV2 } };

  const profiler = new BoundlessRenderProfiler();
  try {
    profiler.start({ threshold: 9999 });
    const callAllWrapper = wrappers.get("Hooks.callAll");
    assert.equal(typeof callAllWrapper, "function");

    // No in-flight render -> delegates to wrapped
    assert.equal(callAllWrapper(() => true, "testHook", {}), true);

    // Simulate active ApplicationV2 render so #recordForHook matches
    const renderWrapper = wrappers.get("foundry.applications.api.ApplicationV2.prototype.render");
    assert.equal(typeof renderWrapper, "function");
    const fakeApp = { state: 2, constructor: { name: "FakeSheet" } };
    let resolveRender;
    const p = renderWrapper.call(fakeApp, () => new Promise((r) => { resolveRender = () => r(fakeApp); }), {}, {});

    // Hooks.callAll during in-flight render must return true for both registered and empty hooks
    assert.equal(callAllWrapper(() => true, "testHook", fakeApp), true);
    assert.equal(callAllWrapper(() => true, "nonExistentHook", fakeApp), true);

    resolveRender();
    await p;
  } finally {
    profiler.stop();
    foundry.applications = prevApps;
    Hooks.callAll = prevCallAll;
    Hooks.events = prevEvents;
    globalThis.libWrapper = prevLibWrapper;
  }
});

test("patchHealthEstimate skips token.isVisible raycast and combats iteration when not hovered", () => {
  const prevLibWrapper = globalThis.libWrapper;
  const prevHe = game.healthEstimate;
  const prevMods = game.modules;
  const prevCombats = game.combats;
  const prevPerfEnabled = PERF_CONFIG.perfEnabled;
  const prevPerfCpu = PERF_CONFIG.perfCpuPerception;

  const wrappers = new Map();
  globalThis.libWrapper = {
    register(_mod, target, fn) { wrappers.set(target, fn); },
    unregister(_mod, target) { wrappers.delete(target); }
  };

  let origOverlayCalls = 0;
  let origShowCalls = 0;
  let combatReads = 0;
  class MockHealthEstimate {
    constructor() {
      this._cache = {};
      this.settings = { display: "default" };
      this.combatOnly = false;
    }
    _handleOverlay(token, hovered) {
      origOverlayCalls++;
      return Boolean(token.isVisible && hovered);
    }
    showCondition(hovered) {
      origShowCalls++;
      return hovered;
    }
  }

  const he = new MockHealthEstimate();
  game.healthEstimate = he;
  game.modules = new Map([["healthEstimate", { active: true }]]);
  game.combats = {
    [Symbol.iterator]() {
      combatReads++;
      return [][Symbol.iterator]();
    }
  };
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfCpuPerception = true;
  _resetWrapperRegistryForTests();
  _resetHealthEstimatePatchForTests();

  try {
    assert.equal(patchHealthEstimate(), true);
    const overlayWrap = wrappers.get("game.healthEstimate.constructor.prototype._handleOverlay");
    const showWrap = wrappers.get("game.healthEstimate.constructor.prototype.showCondition");
    assert.equal(typeof overlayWrap, "function");
    assert.equal(typeof showWrap, "function");

    // 1. Not hovered + no cached overlay -> skips wrapped & never touches token.isVisible
    let visReads = 0;
    const tok = {
      id: "tok1",
      get isVisible() { visReads++; return true; }
    };
    const origOverlay = MockHealthEstimate.prototype._handleOverlay.bind(he);
    overlayWrap.call(he, origOverlay, tok, false);
    assert.equal(visReads, 0);
    assert.equal(origOverlayCalls, 0);

    // 2. Not hovered + visible cached overlay -> hides it without calling token.isVisible
    he._cache.tok1 = { visible: true };
    overlayWrap.call(he, origOverlay, tok, false);
    assert.equal(he._cache.tok1.visible, false);
    assert.equal(visReads, 0);
    assert.equal(origOverlayCalls, 0);

    // 3. Hovered -> delegates to original
    overlayWrap.call(he, origOverlay, tok, true);
    assert.equal(visReads, 1);
    assert.equal(origOverlayCalls, 1);

    // 4. showCondition(false) under display="default" -> short-circuits without touching game.combats
    const origShow = MockHealthEstimate.prototype.showCondition.bind(he);
    assert.equal(showWrap.call(he, origShow, false), false);
    assert.equal(origShowCalls, 0);
    assert.equal(combatReads, 0);

    // 5. showCondition(true) without combatOnly -> returns true directly
    assert.equal(showWrap.call(he, origShow, true), true);
    assert.equal(origShowCalls, 0);

    // 6. combatOnly=true + hovered=true -> delegates to original
    he.combatOnly = true;
    assert.equal(showWrap.call(he, origShow, true), true);
    assert.equal(origShowCalls, 1);

    // 7. Disabled PERF_CONFIG -> delegates cleanly
    PERF_CONFIG.perfEnabled = false;
    overlayWrap.call(he, origOverlay, tok, false);
    assert.equal(origOverlayCalls, 2);
  } finally {
    PERF_CONFIG.perfEnabled = prevPerfEnabled;
    PERF_CONFIG.perfCpuPerception = prevPerfCpu;
    game.healthEstimate = prevHe;
    game.modules = prevMods;
    game.combats = prevCombats;
    globalThis.libWrapper = prevLibWrapper;
    _resetWrapperRegistryForTests();
    _resetHealthEstimatePatchForTests();
  }
});

test("syncVideoTextureCulling pauses off-screen and hidden video tokens, respects user-paused and shared videos, and resumes cleanly", () => {
  const prevCanvas = globalThis.canvas;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevVideoCull = PERF_CONFIG.perfVideoCulling;

  const makeVideo = (paused = false) => ({
    tagName: "VIDEO",
    paused,
    ended: false,
    pauseCalls: 0,
    playCalls: 0,
    pause() { this.paused = true; this.pauseCalls++; },
    play() { this.paused = false; this.playCalls++; return Promise.resolve(); }
  });

  const makeToken = (video, { x, y, visible = true, hidden = false, controlled = false } = {}) => ({
    x, y, w: 140, h: 140,
    visible,
    worldAlpha: 1,
    controlled,
    hover: false,
    isPreview: false,
    document: { x, y, hidden },
    mesh: { texture: { baseTexture: { resource: { source: video } } } }
  });

  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfVideoCulling = true;

    const vOff = makeVideo(false);
    const vHidden = makeVideo(false);
    const vUserPaused = makeVideo(true);
    const vShared = makeVideo(false);
    const vBg = makeVideo(false);

    const tokOff = makeToken(vOff, { x: 9000, y: 4000, visible: true });
    const tokHidden = makeToken(vHidden, { x: 500, y: 500, visible: false });
    const tokUserPaused = makeToken(vUserPaused, { x: 500, y: 500, visible: true });
    const tokSharedOff = makeToken(vShared, { x: 9000, y: 4000, visible: true });
    const tokSharedIn = makeToken(vShared, { x: 600, y: 600, visible: true });
    const tokBg = makeToken(vBg, { x: 9000, y: 4000, visible: true });

    globalThis.canvas = {
      ready: true,
      primary: { background: { texture: { baseTexture: { resource: { source: vBg } } } } },
      tokens: { placeables: [tokOff, tokHidden, tokUserPaused, tokSharedOff, tokSharedIn, tokBg] },
      tiles: { placeables: [] }
    };

    const vp = { minX: 0, maxX: 2000, minY: 0, maxY: 2000 };
    const r1 = syncVideoTextureCulling(vp);
    assert.equal(r1.paused, 2); // vOff + vHidden
    assert.equal(vOff.paused, true);
    assert.equal(vHidden.paused, true);
    assert.equal(vShared.paused, false); // 1 owner in viewport keeps it playing
    assert.equal(vBg.paused, false); // scene background protected
    assert.equal(vUserPaused.paused, true);
    assert.equal(vUserPaused.playCalls, 0); // never auto-plays user-paused video

    // Pan camera over tokOff -> immediately resumes!
    const r2 = syncVideoTextureCulling({ minX: 8500, maxX: 9800, minY: 3500, maxY: 4800 });
    assert.equal(r2.resumed, 1);
    assert.equal(vOff.paused, false);
    assert.equal(vOff.playCalls, 1);

    // Disable perfVideoCulling -> restores vHidden too
    PERF_CONFIG.perfVideoCulling = false;
    syncVideoTextureCulling(vp);
    assert.equal(vHidden.paused, false);
    assert.equal(vUserPaused.playCalls, 0);
  } finally {
    restoreCulledVideos();
    globalThis.canvas = prevCanvas;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfVideoCulling = prevVideoCull;
  }
});

test("resolveCompactResidentZ picks resident LOD for medium maps and opts out for mega-maps or low VRAM", () => {
  // 8192x8192 (maxZoomZ=3) -> full maxZoomZ fits in 64 tiles (~360 MB <= 35% of 1.5 GB)
  const med8k = resolveCompactResidentZ(
    { hasPyramid: true, maxZoomZ: 3, tilePx: 1024, bounds: { x: 0, y: 0, w: 8192, h: 8192 } },
    { maxVramBytes: 1536 * 1024 * 1024, effectiveProfile: "high", visibleLayerCount: 1 }
  );
  assert.ok(med8k);
  assert.equal(med8k.z, 3);
  assert.equal(med8k.tileCount, 64);

  // 10220x9240 (Glitterheim, maxZoomZ=4) -> z=4 is 240 tiles (>64), falls back to resident z=3 (64 tiles)
  const glitter = resolveCompactResidentZ(
    { hasPyramid: true, maxZoomZ: 4, tilePx: 1024, bounds: { x: 0, y: 0, w: 10220, h: 9240 } },
    { maxVramBytes: 1536 * 1024 * 1024, effectiveProfile: "high", visibleLayerCount: 1 }
  );
  assert.ok(glitter);
  assert.equal(glitter.z, 3);
  assert.equal(glitter.tileCount, 64);

  // Mega-map 32768x32768 (maxZoomZ=5) -> null (uses full multi-level streaming)
  assert.equal(resolveCompactResidentZ(
    { hasPyramid: true, maxZoomZ: 5, tilePx: 1024, bounds: { x: 0, y: 0, w: 32768, h: 32768 } },
    { maxVramBytes: 1536 * 1024 * 1024, effectiveProfile: "high", visibleLayerCount: 1 }
  ), null);

  // Low VRAM profile -> null (preserves strict streaming on low-spec GPUs)
  assert.equal(resolveCompactResidentZ(
    { hasPyramid: true, maxZoomZ: 3, tilePx: 1024, bounds: { x: 0, y: 0, w: 8192, h: 8192 } },
    { maxVramBytes: 512 * 1024 * 1024, effectiveProfile: "low", visibleLayerCount: 1 }
  ), null);
});

test("Compact Resident Mode skips intermediate LODs and toggles visibility without retireMesh churn", () => {
  const prevCanvas = globalThis.canvas;
  try {
    globalThis.canvas = { primary: { sortDirty: false }, masks: {} };
    const layer = {
      level: { id: "lvl1", isView: true },
      hasPyramid: true,
      maxZoomZ: 4,
      worldPx: 10220,
      tilePx: 1024,
      bounds: { x: 0, y: 0, w: 10220, h: 9240 },
      pyramidBaseUrl: "/p",
      isUpper: false,
      lastTargetZ: -1,
      lastPyramidKey: ""
    };
    const retired = [];
    const ctrl = Object.create(pyramidMethods);
    ctrl.active = true;
    ctrl.visibleLevelLayers = [layer];
    ctrl.levelLayers = new Map([["lvl1", layer]]);
    ctrl.texMgr = { effectiveProfile: "high", maxVramBytes: 1536 * 1024 * 1024, needsPrune: () => false, cancel: () => {} };
    ctrl.tilesByKey = new Map();
    ctrl.activeOverlays = new Map();
    ctrl._revealTileKeys = new Set();
    ctrl.pendingTileMounts = [];
    ctrl._tilesDirty = false;
    ctrl.retireMesh = (m) => retired.push(m);
    ctrl._syncBaseLayerVisibility = () => false;
    ctrl._stepOverlayLifecycle = () => ({ stillActive: false, retiredCount: 0 });
    ctrl._stepIdleVramPrune = () => {};
    ctrl._hasPendingVisibleRoofs = () => false;
    ctrl._isTranslucentBgLayer = () => false;
    ctrl.getViewportWorldRect = () => ({ x0: 0, y0: 0, x1: 1200, y1: 1200, scale: 0.4 });
    ctrl.ensureTile = () => { throw new Error("should not reload resident tile"); };

    // Clamps low zooms (0.25x, 0.5x) straight to residentZ=3 (skips z=1, z=2), allows z=4 at deep zoom (1.2x)
    assert.equal(ctrl._computeTargetZ(layer, 0.25), 3);
    assert.equal(ctrl._computeTargetZ(layer, 0.5), 3);
    assert.equal(ctrl._computeTargetZ(layer, 1.2), 4);

    // Mount z=0 base plus two ready resident z=3 tiles: (0,0) on screen, (7,7) off screen
    const mOn = { visible: false, unoccludedAlpha: 1 };
    const mOff = { visible: true, unoccludedAlpha: 1 };
    const tileSz = ctrl._getPyramidTileSize(layer, 3);
    ctrl.tilesByKey.set("lvl1::0_0_0", {
      key: "lvl1::0_0_0", levelId: "lvl1", channel: "bg", layer, z: 0, x: 0, y: 0,
      src: "/p/0/0_0.webp", x0: 0, y0: 0, sizePx: 10220, ready: true, mesh: { visible: false }, alpha: 1,
      fadingOut: false, desired: true, isResident: false
    });
    ctrl.tilesByKey.set("lvl1::3_0_0", {
      key: "lvl1::3_0_0", levelId: "lvl1", channel: "bg", layer, z: 3, x: 0, y: 0,
      src: "/p/3/0_0.webp", x0: 0, y0: 0, sizePx: tileSz, ready: true, mesh: mOn, alpha: 1,
      fadingOut: false, desired: false, isResident: true
    });
    ctrl.tilesByKey.set("lvl1::3_7_7", {
      key: "lvl1::3_7_7", levelId: "lvl1", channel: "bg", layer, z: 3, x: 7, y: 7,
      src: "/p/3/7_7.webp", x0: 7 * tileSz, y0: 7 * tileSz, sizePx: tileSz, ready: true, mesh: mOff, alpha: 1,
      fadingOut: false, desired: true, isResident: true
    });

    layer.lastTargetZ = 3;
    ctrl._syncPyramidChannel(layer, { x0: 0, y0: 0, x1: 1000, y1: 1000, scale: 0.5 }, "bg");
    assert.equal(mOn.visible, true, "in-viewport resident tile flips visible immediately");
    assert.equal(mOff.visible, false, "off-viewport resident tile hides instead of retiring");
    assert.equal(retired.length, 0, "zero retireMesh churn");
    assert.equal(ctrl.tilesByKey.size, 3, "resident tiles remain mounted in tilesByKey");
    assert.equal(ctrl._tilesDirty, false, "no swap tick needed when all resident tiles are ready");

    // Step swaps on hidden resident tile must stay clean without retiring or keeping _tilesDirty=true
    ctrl._tilesDirty = true;
    ctrl._stepPyramidTileSwaps(16.6, false, null);
    assert.equal(retired.length, 0);
    assert.equal(ctrl._tilesDirty, false);
  } finally {
    globalThis.canvas = prevCanvas;
  }
});

test("createVisTestPointsWrapper caches static token visibility points, clones against mutation, and invalidates on move or wall change", () => {
  const prevCanvas = globalThis.canvas;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  try {
    const scene = { id: "sc1" };
    globalThis.canvas = { scene };
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    let geomVer = 1;
    let computeCalls = 0;
    const wrapper = createVisTestPointsWrapper(() => geomVer);
    const wrapped = () => {
      computeCalls++;
      return [{ x: 100, y: 200, elevation: 0 }, { x: 150, y: 200, elevation: 0 }];
    };
    const doc = { parent: scene, x: 100, y: 200, elevation: 0, width: 1, height: 1, depth: 1, shape: 0, level: "l0" };

    const p1 = wrapper.call(doc, wrapped);
    assert.equal(computeCalls, 1);
    p1[0].elevation = 999; // Simulate midi-qol mutating returned points

    const p2 = wrapper.call(doc, wrapped);
    assert.equal(computeCalls, 1, "cache hit for unchanged stationary token");
    assert.equal(p2[0].elevation, 0, "cached snapshot isolated from caller mutation");

    // Token moves -> cache miss
    doc.x = 200;
    wrapper.call(doc, wrapped);
    assert.equal(computeCalls, 2);

    // Wall/geometry version bumps -> cache miss
    geomVer++;
    wrapper.call(doc, wrapped);
    assert.equal(computeCalls, 3);

    // Non-empty data override bypasses cache
    wrapper.call(doc, wrapped, { x: 300 });
    assert.equal(computeCalls, 4);
  } finally {
    globalThis.canvas = prevCanvas;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("pruneUnchangedTokenVisibility strips refreshVisibility only when visibility and detectionFilter are unchanged", () => {
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  try {
    globalThis.game = { user: { isGM: false } };
    const makeTok = ({ visible, nextVisible, filter = null, nextFilter = null, flags = ["refreshVisibility"] }) => {
      const tok = {
        destroyed: false,
        visible,
        renderable: true,
        detectionFilter: filter,
        controlled: false,
        isPreview: false,
        document: { hidden: false },
        mesh: { destroyed: false, visible },
        renderFlags: new Set(flags),
        bounds: { x: 0, y: 0, width: 100, height: 100 },
        get isVisible() {
          this.detectionFilter = nextFilter;
          return nextVisible;
        }
      };
      return tok;
    };

    const tUnchanged = makeTok({ visible: true, nextVisible: true });
    const tAppeared = makeTok({ visible: false, nextVisible: true });
    const tFilterChanged = makeTok({ visible: true, nextVisible: true, filter: null, nextFilter: { id: "f1" } });
    const tMoving = makeTok({ visible: true, nextVisible: true, flags: ["refreshVisibility", "refreshPosition"] });

    globalThis.canvas = {
      visibility: { tokenVision: false },
      tokens: { placeables: [tUnchanged, tAppeared, tFilterChanged, tMoving] }
    };

    const skipped = pruneUnchangedTokenVisibility();
    assert.equal(skipped, 1);
    assert.equal(tUnchanged.renderFlags.has("refreshVisibility"), false, "unchanged stationary token pruned");
    assert.equal(tAppeared.renderFlags.has("refreshVisibility"), true, "visibility change preserved");
    assert.equal(tFilterChanged.renderFlags.has("refreshVisibility"), true, "detectionFilter change preserved");
    assert.equal(tMoving.renderFlags.has("refreshVisibility"), true, "multi-flag moving token untouched");
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
  }
});

test("shouldThrottleAnimInitializeSources throttles mid-animation frames but never skips start, finish, elevation, or long jumps", () => {
  const tok = { document: { x: 110, y: 100 }, hasLimitedSourceAngle: false };
  const state = { lastMs: 1000, lastX: 100, lastY: 100, lastCostMs: 1.5 };

  // Mid-animation, 10px moved, 7ms elapsed -> throttle
  assert.equal(
    shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 110 }, context: { time: 50, duration: 250 } }, state, 1007),
    true
  );
  // Final frame (time >= duration) -> never throttle
  assert.equal(
    shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 110 }, context: { time: 250, duration: 250 } }, state, 1007),
    false
  );
  // Elevation change -> never throttle
  assert.equal(
    shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 110, elevation: 10 }, context: { time: 50, duration: 250 } }, state, 1007),
    false
  );
  // Fast jump >= 45px -> never throttle
  tok.document.x = 160;
  assert.equal(
    shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 160 }, context: { time: 50, duration: 250 } }, state, 1007),
    false
  );
  // Elapsed >= adaptive window (22ms) -> allow refresh
  tok.document.x = 110;
  assert.equal(
    shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 110 }, context: { time: 50, duration: 250 } }, state, 1025),
    false
  );
});

test("patchFxMaster prevents destroyed _sceneClipMask null.clear crashes and skips idle renderFrame on effect-free scenes", () => {
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const prevCanvas = globalThis.canvas;
  const prevLw = globalThis.libWrapper;
  const prevHooks = globalThis.Hooks;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  try {
    _resetWrapperRegistryForTests();
    _resetFxMasterPatchForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    let renderCalls = 0;
    let stackThrows = false;
    let rows = [];
    class FakeCompositor {
      constructor() {
        this._sceneClipMask = { destroyed: true, _geometry: null, clear() { throw new TypeError("Cannot read properties of null (reading 'clear')"); } };
        this._displayContainer = { destroyed: false };
      }
      _collectRenderableRows() { return rows; }
      renderFrame() {
        renderCalls++;
        if (this._sceneClipMask) this._sceneClipMask.clear();
      }
      detachLayer() {}
    }
    class FakeStackLayer {
      _animate() {
        if (stackThrows) throw new TypeError("Cannot read properties of null (reading 'clear')");
      }
    }
    class FakeParticlesLayer {
      particleEffects = new Map();
      regionEffects = new Map();
      stackEntries = new Map();
      _dyingSceneEffects = new Set();
      animateCalls = 0;
      _animate() { this.animateCalls++; }
    }

    const comp = new FakeCompositor();
    const stackLayer = new FakeStackLayer();
    const particlesLayer = new FakeParticlesLayer();

    globalThis.CONFIG = {
      fxmaster: {
        GlobalEffectsCompositor: FakeCompositor,
        getGlobalEffectsCompositor: () => comp
      },
      Canvas: {
        layers: {
          fxstack: { layerClass: FakeStackLayer },
          particleeffects: { layerClass: FakeParticlesLayer }
        }
      }
    };
    globalThis.canvas = {
      scene: { id: "scene-1" },
      particleeffects: particlesLayer,
      filtereffects: { stackEntries: new Map(), regionMasks: new Map() }
    };
    globalThis.game = { modules: new Map([["fxmaster", { active: true }]]) };
    globalThis.Hooks = { on() {} };
    globalThis.libWrapper = {
      register(_mod, target, fn) {
        const parts = target.split(".");
        let obj = globalThis;
        for (let i = 0; i < parts.length - 1; i++) obj = obj[parts[i]];
        const prop = parts[parts.length - 1];
        const orig = obj[prop];
        obj[prop] = function (...a) { return fn.call(this, orig.bind(this), ...a); };
      },
      unregister() {}
    };

    assert.equal(patchFxMaster(), true);

    // 1. Destroyed _sceneClipMask is sanitized BEFORE renderFrame -> zero null.clear() crash!
    comp.renderFrame();
    assert.equal(comp._sceneClipMask, null);
    assert.equal(renderCalls, 1);

    // 2. Subsequent idle frames on the same empty scene skip renderFrame completely
    comp.renderFrame();
    comp.renderFrame();
    assert.equal(renderCalls, 1, "idle empty scene skips redundant FXMaster renderFrame calls");

    // 3. Adding a live particle effect immediately resumes renderFrame and ParticleEffectsLayer._animate
    particlesLayer._animate();
    assert.equal(particlesLayer.animateCalls, 0, "idle ParticleEffectsLayer skipped");
    particlesLayer.particleEffects.set("rain", {});
    particlesLayer._animate();
    assert.equal(particlesLayer.animateCalls, 1, "active ParticleEffectsLayer runs normally");
    comp.renderFrame();
    assert.equal(renderCalls, 2, "live FXMaster effect resumes renderFrame immediately");

    // 4. Unexpected throw inside GlobalEffectsStackLayer._animate is caught so PIXI.Ticker never stalls
    stackThrows = true;
    assert.doesNotThrow(() => stackLayer._animate());
    assert.equal(sanitizeFxMasterCompositor({ _filterPassSceneClipMask: { destroyed: false, geometry: null } }), 1);
  } finally {
    _resetFxMasterPatchForTests();
    _resetWrapperRegistryForTests();
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
    globalThis.canvas = prevCanvas;
    globalThis.libWrapper = prevLw;
    globalThis.Hooks = prevHooks;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("applyLightingRenderScale caps HiDPI auto lighting filters and illumination renderTexture to 1x and restores on full", async () => {
  const { applyLightingRenderScale } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevBoundless = globalThis.Boundless;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevScale = PERF_CONFIG.perfLightingScale;
  try {
    globalThis.game = { modules: new Map() };
    globalThis.Boundless = { _mounting: false };
    const makeFilter = () => ({ destroyed: false, resolution: 2 });
    const illumF = makeFilter();
    const colorF = makeFilter();
    const darkF = makeFilter();
    let rtRes = 2;
    let resizeCalls = 0;
    const illumRt = {
      destroyed: false,
      get resolution() { return rtRes; },
      baseTexture: { destroyed: false, setResolution(v) { rtRes = v; } },
      resize(_w, _h) { resizeCalls++; }
    };
    globalThis.canvas = {
      ready: true,
      performance: { mode: 2 },
      app: { renderer: { resolution: 2, screen: { width: 1600, height: 1000 }, renderTexture: { current: null } } },
      effects: {
        illumination: { filter: illumF, renderTexture: illumRt },
        coloration: { filter: colorF },
        darkness: { filter: darkF }
      }
    };

    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfLightingScale = "auto";
    applyLightingRenderScale();
    assert.equal(illumF.resolution, 1, "auto on 2x Retina caps illumination filter to 1.0");
    assert.equal(colorF.resolution, 1, "auto on 2x Retina caps coloration filter to 1.0");
    assert.equal(darkF.resolution, 1, "auto on 2x Retina caps darkness filter to 1.0");
    assert.equal(rtRes, 1, "auto on 2x Retina caps illumination renderTexture to 1.0");
    assert.equal(resizeCalls, 1);

    PERF_CONFIG.perfLightingScale = "full";
    applyLightingRenderScale();
    assert.equal(illumF.resolution, 2, "full mode restores native 2x resolution");
    assert.equal(colorF.resolution, 2, "full mode restores native 2x coloration resolution");
    assert.equal(rtRes, 2, "full mode restores native 2x illumination renderTexture");
    assert.equal(resizeCalls, 2);
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.Boundless = prevBoundless;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfLightingScale = prevScale;
  }
});

test("updateStandardLightMeshCulling and patchLightSourceAnimate pause off-screen animated lights and restore in-view ones", async () => {
  const { updateStandardLightMeshCulling, restoreAllStandardCulling, patchLightSourceAnimate, _resetLightAnimatePatchForTests } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG, perfStats } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevAuto = PERF_CONFIG.perfAutoCulling;
  try {
    _resetLightAnimatePatchForTests();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfAutoCulling = true;
    perfStats.autoCulledLightAnims = 0;

    class FakeRenderedEffectSource {
      constructor(x, y, radius) {
        this.x = x;
        this.y = y;
        this.radius = radius;
        this.animCalls = 0;
        this.layers = {
          background: { mesh: { renderable: true, destroyed: false } },
          illumination: { mesh: { renderable: true, destroyed: false } },
          coloration: { mesh: { renderable: true, destroyed: false } }
        };
      }
      animate(_dt) { this.animCalls++; }
    }

    globalThis.foundry = { canvas: { sources: { RenderedEffectSource: FakeRenderedEffectSource } } };
    globalThis.libWrapper = {
      register(_mod, target, fn) {
        const parts = target.split(".");
        let obj = globalThis;
        for (let i = 0; i < parts.length - 1; i++) obj = obj[parts[i]];
        const prop = parts[parts.length - 1];
        const orig = obj[prop];
        obj[prop] = function (...a) { return fn.call(this, orig.bind(this), ...a); };
      },
      unregister() {}
    };

    const near = new FakeRenderedEffectSource(500, 500, 300);
    const far1 = new FakeRenderedEffectSource(8000, 8000, 300);
    const far2 = new FakeRenderedEffectSource(8500, 8200, 200);
    const far3 = new FakeRenderedEffectSource(9000, 7500, 250);
    const lightSources = new Set([near, far1, far2, far3]);

    globalThis.canvas = {
      ready: true,
      scene: { flags: {} },
      level: { flags: {} },
      stage: { worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } },
      app: { renderer: { screen: { x: 0, y: 0, width: 1600, height: 1000 } } },
      effects: { lightSources, darknessSources: new Set() },
      environment: { globalLightSource: null }
    };

    assert.equal(patchLightSourceAnimate(), true);
    const culled = updateStandardLightMeshCulling();
    assert.equal(culled, 3, "3 far lights culled when >= 4 light sources exist");
    assert.equal(near._blStdCulled, false);
    assert.equal(far1._blStdCulled, true);
    assert.equal(far1.layers.illumination.mesh.renderable, false);

    near.animate(16);
    far1.animate(16);
    far2.animate(16);
    assert.equal(near.animCalls, 1, "in-view light animates normally");
    assert.equal(far1.animCalls, 0, "off-screen light animation skipped");
    assert.equal(far2.animCalls, 0, "off-screen light animation skipped");
    assert.equal(perfStats.autoCulledLightAnims, 2);

    restoreAllStandardCulling();
    assert.equal(far1._blStdCulled, false);
    assert.equal(far1.layers.illumination.mesh.renderable, true);
    far1.animate(16);
    assert.equal(far1.animCalls, 1, "restored light resumes animation immediately");
  } finally {
    _resetLightAnimatePatchForTests();
    _resetWrapperRegistryForTests();
    globalThis.canvas = prevCanvas;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfAutoCulling = prevAuto;
  }
});

test("applyLightingRenderScale switches SMAA/FXAA by anti-aliasing setting and disables Interface VoidFilter on tokenless scenes", async () => {
  const { applyLightingRenderScale, resolveAntiAliasingMode, disposeStageFxaaFilter } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevBoundless = globalThis.Boundless;
  const prevPixi = globalThis.PIXI;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevScale = PERF_CONFIG.perfLightingScale;
  const prevAa = PERF_CONFIG.perfAntiAliasing;
  try {
    globalThis.game = { modules: new Map() };
    globalThis.Boundless = { active: false, _mounting: false };
    class SMAAFilter { constructor() { this.enabled = true; this.destroyed = false; } }
    class FXAAFilter { constructor() { this.enabled = true; this.destroyed = false; } destroy() { this.destroyed = true; } }
    class VoidFilter { constructor() { this.enabled = true; this.destroyed = false; } }
    globalThis.PIXI = { ...(prevPixi || {}), FXAAFilter };
    const smaa = new SMAAFilter();
    const ifVoid = new VoidFilter();
    const visF = { destroyed: false, resolution: 2 };
    globalThis.canvas = {
      ready: true,
      performance: { mode: 2 },
      stage: { filters: [smaa] },
      interface: { filters: [ifVoid] },
      visibility: { filters: [visF] },
      tokens: { placeables: [], objects: { children: [] } },
      scene: { tokens: { size: 0 } },
      app: { renderer: { resolution: 2, screen: { width: 1600, height: 1000 }, renderTexture: { current: null } } },
      effects: { illumination: {}, coloration: {}, darkness: {} }
    };

    assert.equal(resolveAntiAliasingMode("auto", 1, true), "smaa");
    assert.equal(resolveAntiAliasingMode("auto", 2, true), "fxaa");
    assert.equal(resolveAntiAliasingMode("fxaa", 1, true), "fxaa");
    assert.equal(resolveAntiAliasingMode("smaa", 2, true), "smaa");
    assert.equal(resolveAntiAliasingMode("fxaa", 2, false), "smaa");

    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfLightingScale = "auto";
    PERF_CONFIG.perfAntiAliasing = "auto";
    applyLightingRenderScale();
    assert.equal(smaa.enabled, false, "SMAAFilter disabled on 2x Retina in auto mode");
    assert.equal(globalThis.canvas.stage.filters.some(f => f instanceof FXAAFilter && f.enabled), true, "FXAAFilter enabled on 2x Retina in auto mode");
    assert.equal(ifVoid.enabled, false, "Interface VoidFilter disabled on tokenless scene");
    assert.equal(visF.resolution, 1, "VisibilityFilter capped to 1.0 on 2x Retina");

    // Adding a token keeps Interface VoidFilter enabled for Token.voidMesh safety
    globalThis.canvas.tokens.placeables = [{}];
    applyLightingRenderScale();
    assert.equal(ifVoid.enabled, true, "Interface VoidFilter re-enabled when tokens exist");
    assert.equal(smaa.enabled, false, "SMAAFilter stays disabled on 2x Retina");

    // 1x display in auto mode restores SMAA and removes FXAA
    globalThis.canvas.app.renderer.resolution = 1;
    applyLightingRenderScale();
    assert.equal(smaa.enabled, true, "1x display restores SMAAFilter in auto mode");
    assert.equal(globalThis.canvas.stage.filters.some(f => f instanceof FXAAFilter), false, "1x display removes FXAAFilter in auto mode");

    // Explicit fxaa enables FXAA even on 1x
    PERF_CONFIG.perfAntiAliasing = "fxaa";
    applyLightingRenderScale();
    assert.equal(smaa.enabled, false, "fxaa mode disables SMAAFilter on 1x");
    assert.equal(globalThis.canvas.stage.filters.some(f => f instanceof FXAAFilter && f.enabled), true, "fxaa mode enables FXAAFilter on 1x");

    // Explicit smaa restores SMAA on 2x; full lighting scale restores VisibilityFilter
    globalThis.canvas.app.renderer.resolution = 2;
    PERF_CONFIG.perfAntiAliasing = "smaa";
    PERF_CONFIG.perfLightingScale = "full";
    applyLightingRenderScale();
    assert.equal(smaa.enabled, true, "smaa mode restores SMAAFilter on 2x");
    assert.equal(visF.resolution, 2, "full mode restores VisibilityFilter resolution");

    // Fallback to SMAA when PIXI.FXAAFilter is unavailable
    globalThis.PIXI = {};
    PERF_CONFIG.perfAntiAliasing = "fxaa";
    applyLightingRenderScale();
    assert.equal(smaa.enabled, true, "missing PIXI.FXAAFilter safely falls back to SMAAFilter");
  } finally {
    disposeStageFxaaFilter();
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.Boundless = prevBoundless;
    globalThis.PIXI = prevPixi;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfLightingScale = prevScale;
    PERF_CONFIG.perfAntiAliasing = prevAa;
  }
});

test("syncVideoTextureCulling preserves video BaseTexture mipmaps and pauses off-screen ring.subjectTexture videos", async () => {
  const { syncVideoTextureCulling, restoreCulledVideos } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevPixi = globalThis.PIXI;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevVc = PERF_CONFIG.perfVideoCulling;
  try {
    globalThis.PIXI = { MIPMAP_MODES: { OFF: 0, POW2: 1, ON: 2 } };
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfVideoCulling = true;

    const videoEl = { tagName: "VIDEO", paused: false, ended: false, pause() { this.paused = true; }, play() { this.paused = false; } };
    const bt = { mipmap: 2, destroyed: false, resource: { source: videoEl } };
    const offTok = {
      visible: true, worldAlpha: 1, destroyed: false, x: 5000, y: 5000, w: 140, h: 140,
      document: { hidden: false, x: 5000, y: 5000 },
      ring: { subjectTexture: { baseTexture: bt } }
    };
    globalThis.canvas = {
      ready: true,
      primary: {},
      tokens: { placeables: [offTok] },
      tiles: { placeables: [] }
    };

    const res = syncVideoTextureCulling({ minX: 0, maxX: 1000, minY: 0, maxY: 1000 });
    assert.equal(res.paused, 1, "off-screen ring.subjectTexture video is paused");
    assert.equal(videoEl.paused, true);
    assert.equal(bt.mipmap, 2, "video BaseTexture mipmap smoothing is preserved");

    restoreCulledVideos();
    assert.equal(videoEl.paused, false);
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.PIXI = prevPixi;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfVideoCulling = prevVc;
  }
});

test("runDiceSoNiceWarmupStep prewarms standard polyhedral dice meshes and compiles shaders once without throwing", async () => {
  const { runDiceSoNiceWarmupStep, _resetDsnWarmupForTests } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG, perfStats } = await import("../scripts/perf-patcher.mjs");
  const prevGame = globalThis.game;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  try {
    _resetDsnWarmupForTests();
    PERF_CONFIG.perfEnabled = true;
    perfStats.dsnDiceWarmed = 0;

    const created = [];
    let compileAsyncCalls = 0;
    const scopedCache = { type: "board" };
    const fakeApp = { global: { colorset: "sea_glass", system: "standard" } };
    globalThis.game = {
      user: { active: true, getFlag: () => fakeApp },
      users: [],
      dice3d: {
        isEnabled: () => true,
        box: {
          rolling: false,
          _preparingThrow: false,
          config: { appearance: fakeApp },
          dicefactory: {
            getAppearanceForDice: (_app, dieType) => ({ system: "standard", colorset: "sea_glass", dieType }),
            create: async (cache, dieType, app) => {
              assert.equal(cache, scopedCache);
              created.push(`${dieType}:${app.colorset}`);
              return { isMesh: true, dieType };
            }
          },
          diceScene: {
            scene: { id: "dsn-scene" },
            camera: { id: "dsn-cam" },
            renderer: {
              scopedTextureCache: scopedCache,
              compileAsync: async (_mesh, _cam, _scene) => { compileAsyncCalls++; }
            }
          }
        }
      }
    };

    const count1 = await runDiceSoNiceWarmupStep(undefined, 0);
    assert.equal(count1, 7, "warms all 7 standard dice types (d20..d100)");
    assert.equal(perfStats.dsnDiceWarmed, 7);
    assert.equal(compileAsyncCalls, 1, "compiles WebGL shader pipeline once via compileAsync");
    assert.ok(created.includes("d20:sea_glass") && created.includes("d6:sea_glass"));

    // Second run is a clean cache hit with zero duplicate work
    const count2 = await runDiceSoNiceWarmupStep(undefined, 0);
    assert.equal(count2, 0, "already warmed dice keys are skipped");
  } finally {
    _resetDsnWarmupForTests();
    globalThis.game = prevGame;
    PERF_CONFIG.perfEnabled = prevEnabled;
  }
});

test("CanvasDepthMask on-demand toggles autoRender on standard scenes, marks dirty, and restores cleanly", async () => {
  const {
    syncStandardDepthMaskOnDemand,
    markStandardDepthMaskDirty,
    restoreStandardDepthMaskAutoRender
  } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG, perfStats } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevAuto = PERF_CONFIG.perfAutoCulling;
  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfAutoCulling = true;
    perfStats.depthMaskMarkedDirty = 0;

    const dm = { autoRender: true, renderDirty: false, destroyed: false };
    globalThis.canvas = {
      ready: true,
      scene: { flags: {} },
      level: { flags: {} },
      masks: { depth: dm }
    };

    assert.equal(syncStandardDepthMaskOnDemand(), true);
    assert.equal(dm.autoRender, false, "standard scene switches depth mask to on-demand");
    assert.equal(dm.renderDirty, true, "initial renderDirty set so first frame renders");

    dm.renderDirty = false;
    assert.equal(markStandardDepthMaskDirty(), true);
    assert.equal(dm.renderDirty, true);
    assert.equal(perfStats.depthMaskMarkedDirty, 1);

    assert.equal(restoreStandardDepthMaskAutoRender(), true);
    assert.equal(dm.autoRender, true, "restore restores original autoRender=true");
    assert.equal(dm._blStdOrigAutoRender, undefined);
  } finally {
    globalThis.canvas = prevCanvas;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfAutoCulling = prevAuto;
  }
});

test("applyLightingRenderScale caps CanvasVisionMask AlphaBlurFilter and renderTexture to 1x on HiDPI", async () => {
  const { applyLightingRenderScale } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevBoundless = globalThis.Boundless;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevScale = PERF_CONFIG.perfLightingScale;
  try {
    globalThis.game = { modules: new Map() };
    globalThis.Boundless = { active: false, _mounting: false };
    const blurF = { destroyed: false, resolution: 2 };
    let visRtRes = 2;
    let visResizes = 0;
    const visionMask = {
      destroyed: false,
      renderDirty: false,
      filters: [blurF],
      renderTexture: {
        destroyed: false,
        get resolution() { return visRtRes; },
        baseTexture: { destroyed: false, setResolution(v) { visRtRes = v; } },
        resize() { visResizes++; }
      }
    };
    globalThis.canvas = {
      ready: true,
      performance: { mode: 2 },
      app: { renderer: { resolution: 2, screen: { width: 1600, height: 1000 }, renderTexture: { current: null } } },
      effects: { illumination: {}, coloration: {}, darkness: {} },
      masks: { vision: visionMask }
    };

    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfLightingScale = "auto";
    applyLightingRenderScale();
    assert.equal(blurF.resolution, 1, "VisionMask AlphaBlurFilter capped to 1.0 on 2x Retina");
    assert.equal(visRtRes, 1, "VisionMask renderTexture capped to 1.0 on 2x Retina");
    assert.equal(visionMask.renderDirty, true);
    assert.equal(visResizes, 1);

    PERF_CONFIG.perfLightingScale = "full";
    applyLightingRenderScale();
    assert.equal(blurF.resolution, 2, "full mode restores VisionMask AlphaBlurFilter resolution");
    assert.equal(visRtRes, 2, "full mode restores VisionMask renderTexture resolution");
    assert.equal(visResizes, 2);
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.Boundless = prevBoundless;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfLightingScale = prevScale;
  }
});

test("patchActorAndRollMicroCaches fast-paths Roll.parse, caches final-phase getRollData, and yields to empyrea-api", async () => {
  const { patchActorAndRollMicroCaches, _resetActorMicroCachesForTests } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG, perfStats } = await import("../scripts/perf-patcher.mjs");
  const prevGame = globalThis.game;
  const prevFoundry = globalThis.foundry;
  const prevConfig = globalThis.CONFIG;
  const prevLw = globalThis.libWrapper;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  try {
    _resetActorMicroCachesForTests();
    _resetWrapperRegistryForTests();
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    perfStats.rollParseFastHits = 0;
    perfStats.actorRollDataHits = 0;

    // 1. Yields cleanly when empyrea-api is active
    globalThis.game = { modules: new Map([["empyrea-api", { active: true }]]) };
    assert.equal(patchActorAndRollMicroCaches(), false, "must yield when empyrea-api is active");

    // 2. Installs cleanly when empyrea-api is absent
    globalThis.game = { modules: new Map() };
    let parseOrigCalls = 0;
    let rollDataOrigCalls = 0;
    class FakeNumericTerm { constructor(cfg) { this.number = cfg.number; } }
    class FakeActor {
      getRollData(opts) { rollDataOrigCalls++; return { str: 4, det: Boolean(opts?.deterministic) }; }
      applyActiveEffects(phase) {
        if (phase === "final") {
          const a = this.getRollData({ deterministic: true });
          const b = this.getRollData({ deterministic: true });
          assert.notEqual(a, b, "returns shallow copy so caller mutation cannot poison cache");
          assert.equal(a.str, 4);
        }
      }
    }
    globalThis.foundry = {
      helpers: { Localization: class { getListFormatter() { return { format: (x) => x.join(",") }; } } },
      dice: {
        Roll: { parse(f) { parseOrigCalls++; return [{ raw: f }]; } },
        terms: { NumericTerm: FakeNumericTerm }
      }
    };
    globalThis.CONFIG = { Actor: { documentClass: FakeActor } };
    globalThis.libWrapper = {
      register(_mod, target, fn) {
        const parts = target.split(".");
        let obj = globalThis;
        for (let i = 0; i < parts.length - 1; i++) obj = obj[parts[i]];
        const prop = parts[parts.length - 1];
        const orig = obj[prop];
        obj[prop] = function (...a) { return fn.call(this, orig.bind(this), ...a); };
      },
      unregister() {}
    };

    assert.equal(patchActorAndRollMicroCaches(), true);
    const terms = globalThis.foundry.dice.Roll.parse("60");
    assert.equal(terms.length, 1);
    assert.equal(terms[0].number, 60);
    assert.equal(parseOrigCalls, 0);
    assert.equal(perfStats.rollParseFastHits, 1);

    const diceTerms = globalThis.foundry.dice.Roll.parse("2d6+3");
    assert.equal(diceTerms[0].raw, "2d6+3");
    assert.equal(parseOrigCalls, 1);

    const actor = new FakeActor();
    actor.applyActiveEffects("final");
    assert.equal(rollDataOrigCalls, 1, "second getRollData inside applyActiveEffects('final') hits cache");
    assert.equal(perfStats.actorRollDataHits, 1);
    // Outside applyActiveEffects("final"), cache is cleared so fresh data is returned
    actor.getRollData({ deterministic: true });
    assert.equal(rollDataOrigCalls, 2);
  } finally {
    _resetActorMicroCachesForTests();
    _resetWrapperRegistryForTests();
    globalThis.game = prevGame;
    globalThis.foundry = prevFoundry;
    globalThis.CONFIG = prevConfig;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("applyDedupedTokenStateFlags skips unchanged stationary tokens on refreshState broadcasts and updates on state change", async () => {
  const { applyDedupedTokenStateFlags, resetTokenStateSnapForTests } = await import("../scripts/perf-cpu.mjs");
  const { perfStats } = await import("../scripts/perf-patcher.mjs");
  resetTokenStateSnapForTests();
  perfStats.tokenStateBroadcastSkipped = 0;

  const makeTok = (opts = {}) => {
    const tok = {
      destroyed: false,
      visible: true,
      isVisible: true,
      controlled: false,
      hover: false,
      isPreview: false,
      targeted: new Set(),
      detectionFilter: null,
      mesh: { visible: true, destroyed: false },
      document: { hidden: false, disposition: -1, alpha: 1, locked: false, displayName: 20, displayBars: 20 },
      rfCalls: 0,
      renderFlags: { set() { tok.rfCalls++; } },
      ...opts
    };
    return tok;
  };

  const tMoving = makeTok({ controlled: true });
  const tStill1 = makeTok();
  const tStill2 = makeTok();
  const layer = { active: true, highlightObjects: false, placeables: [tMoving, tStill1, tStill2] };

  // First broadcast warms snapshots -> all 3 tokens update
  assert.equal(applyDedupedTokenStateFlags(layer, { refreshState: true }), 0);
  assert.equal(tMoving.rfCalls, 1);
  assert.equal(tStill1.rfCalls, 1);
  assert.equal(tStill2.rfCalls, 1);

  // Second broadcast with no changes -> controlled token updates, 2 stationary tokens skipped
  assert.equal(applyDedupedTokenStateFlags(layer, { refreshState: true }), 2);
  assert.equal(tMoving.rfCalls, 2);
  assert.equal(tStill1.rfCalls, 1);
  assert.equal(tStill2.rfCalls, 1);
  assert.equal(perfStats.tokenStateBroadcastSkipped, 2);

  // Changing visibility or disposition immediately re-triggers refreshState on that token
  tStill1.visible = false;
  tStill2.document.disposition = 1;
  assert.equal(applyDedupedTokenStateFlags(layer, { refreshState: true }), 0);
  assert.equal(tStill1.rfCalls, 2);
  assert.equal(tStill2.rfCalls, 2);

  // Toggling highlightObjects immediately updates all stationary tokens
  layer.highlightObjects = true;
  assert.equal(applyDedupedTokenStateFlags(layer, { refreshState: true }), 0);
  assert.equal(tStill1.rfCalls, 3);
  assert.equal(tStill2.rfCalls, 3);

  // vision-5e regression: never invoke Token#isVisible getter (which mutates detectionFilter = null)
  const silhouette = { name: "DarkSilhouetteFilter" };
  let isVisReads = 0;
  const tVision5e = makeTok({
    visible: true,
    detectionFilter: silhouette,
    _detectionFilter: silhouette,
    _detectionLevel: 1,
    mesh: { visible: false, destroyed: false }
  });
  Object.defineProperty(tVision5e, "isVisible", {
    get() {
      isVisReads++;
      this.detectionFilter = null;
      return true;
    }
  });
  applyDedupedTokenStateFlags({ active: true, highlightObjects: false, placeables: [tVision5e] }, { refreshState: true });
  assert.equal(isVisReads, 0, "applyDedupedTokenStateFlags must not read token.isVisible");
  assert.equal(tVision5e.detectionFilter, silhouette, "vision-5e detectionFilter must stay intact");

  const origCanvas = globalThis.canvas;
  try {
    const rfSet = new Set(["refreshVisibility"]);
    tVision5e.renderFlags = rfSet;
    globalThis.canvas = { tokens: { placeables: [tVision5e] }, visibility: { tokenVision: false } };
    const { pruneUnchangedTokenVisibility } = await import("../scripts/perf-cpu.mjs");
    assert.equal(pruneUnchangedTokenVisibility(), 0);
    assert.equal(isVisReads, 0, "pruneUnchangedTokenVisibility must not call isVisible on vision-5e tokens");
    assert.equal(tVision5e.detectionFilter, silhouette);
    assert.equal(rfSet.has("refreshVisibility"), true);
  } finally {
    globalThis.canvas = origCanvas;
  }
});

test("shouldRunPanStandardCulling skips redundant micro-pan ticks within threshold and triggers on >=140px or >=6% zoom", async () => {
  const { shouldRunPanStandardCulling } = await import("../scripts/perf-auto.mjs");
  const last = { x: 1000, y: 1000, scale: 1.0 };
  assert.equal(shouldRunPanStandardCulling({ pivot: { x: 1050, y: 1020 }, scale: { x: 1.02 } }, last), false);
  assert.equal(shouldRunPanStandardCulling({ pivot: { x: 1150, y: 1000 }, scale: { x: 1.0 } }, last), true);
  assert.equal(shouldRunPanStandardCulling({ pivot: { x: 1000, y: 1000 }, scale: { x: 1.08 } }, last), true);
  assert.equal(shouldRunPanStandardCulling({ pivot: { x: 1000, y: 1000 }, scale: { x: 1.0 } }, null), true);
});

test("hasRenderableSequencerContent skips empty filtered graphics and passes through when graphicsData or sprites exist", async () => {
  const { hasRenderableSequencerContent } = await import("../scripts/perf-gpu.mjs");
  const emptyTree = {
    visible: true,
    renderable: true,
    worldAlpha: 1,
    children: [
      {
        visible: true,
        renderable: true,
        worldAlpha: 1,
        children: [
          { visible: true, renderable: true, worldAlpha: 1, geometry: { graphicsData: [] }, filters: [{}], children: [] },
          { visible: true, renderable: true, worldAlpha: 1, geometry: { graphicsData: [] }, filters: [{}], children: [] }
        ]
      }
    ]
  };
  assert.equal(hasRenderableSequencerContent(emptyTree), false, "empty Sequencer graphics tree has no renderable content");

  emptyTree.children[0].children[0].geometry.graphicsData.push({ shape: {} });
  assert.equal(hasRenderableSequencerContent(emptyTree), true, "non-empty graphicsData makes Sequencer layer renderable");

  emptyTree.children[0].children[0].geometry.graphicsData.length = 0;
  emptyTree.children[0].children.push({ visible: true, renderable: true, worldAlpha: 1, texture: { valid: true }, children: [] });
  assert.equal(hasRenderableSequencerContent(emptyTree), true, "visible sprite/text makes Sequencer layer renderable");
});

test("applyLightingRenderScale caps CanvasOcclusionMask and CanvasDepthMask to 1x on HiDPI while keeping background.lighting at native resolution", async () => {
  const { applyLightingRenderScale } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevBoundless = globalThis.Boundless;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevScale = PERF_CONFIG.perfLightingScale;
  try {
    globalThis.game = { modules: new Map() };
    globalThis.Boundless = { active: false, _mounting: false };
    const bgFilter = { destroyed: false, resolution: 2 };
    let occRes = 2;
    let occResized = 0;
    const occRt = {
      destroyed: false,
      get resolution() { return occRes; },
      baseTexture: { destroyed: false, setResolution(r) { occRes = r; } },
      resize() { occResized++; }
    };
    const occMask = { destroyed: false, renderTexture: occRt, renderDirty: false };
    let depthRes = 2;
    let depthResized = 0;
    const depthRt = {
      destroyed: false,
      get resolution() { return depthRes; },
      baseTexture: { destroyed: false, setResolution(r) { depthRes = r; } },
      resize() { depthResized++; }
    };
    const depthMask = { destroyed: false, renderTexture: depthRt, renderDirty: false };
    globalThis.canvas = {
      ready: true,
      performance: { mode: 2 },
      stage: { filters: [] },
      masks: { occlusion: occMask, depth: depthMask },
      app: { renderer: { resolution: 2, screen: { width: 1600, height: 1000 }, renderTexture: { current: null } } },
      effects: { background: { lighting: { filter: bgFilter } }, illumination: {}, coloration: {}, darkness: {} }
    };

    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfLightingScale = "auto";
    applyLightingRenderScale();
    assert.equal(bgFilter.resolution, 2, "background.lighting filter stays at native resolution so tokens under contrast/saturation lights never pixelate");
    assert.equal(occRes, 1, "CanvasOcclusionMask renderTexture capped to 1x on 2x Retina");
    assert.equal(occMask.renderDirty, true, "CanvasOcclusionMask marked dirty after cap");
    assert.equal(occResized, 1);
    assert.equal(depthRes, 1, "CanvasDepthMask renderTexture capped to 1x on 2x Retina");
    assert.equal(depthMask.renderDirty, true, "CanvasDepthMask marked dirty after cap");
    assert.equal(depthResized, 1);

    PERF_CONFIG.perfLightingScale = "full";
    applyLightingRenderScale();
    assert.equal(bgFilter.resolution, 2, "background.lighting remains at native resolution in full mode");
    assert.equal(occRes, 2, "full mode restores CanvasOcclusionMask renderTexture resolution");
    assert.equal(occResized, 2);
    assert.equal(depthRes, 2, "full mode restores CanvasDepthMask renderTexture resolution");
    assert.equal(depthResized, 2);
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.Boundless = prevBoundless;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfLightingScale = prevScale;
  }
});

test("updateStandardSceneCulling culls off-screen Token primary meshes (including filtered ones) and restores them cleanly", async () => {
  const { updateStandardSceneCulling, restoreAllStandardCulling } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG, perfStats } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevAuto = PERF_CONFIG.perfAutoCulling;
  try {
    const makeTok = (x, y, extra = {}) => ({
      x, y, w: 140, h: 140,
      controlled: false, hover: false, isPreview: false,
      mesh: { destroyed: false, renderable: true, filters: extra.filters || [] },
      ...extra
    });
    const inViewTok = makeTok(500, 500);
    const farTok = makeTok(8000, 8000, { filters: [{ name: "CorpseHolesFilter" }] });
    const farControlled = makeTok(8500, 8500, { controlled: true });
    const farMoving = makeTok(9000, 9000, { movementAnimationPromise: Promise.resolve() });

    globalThis.canvas = {
      ready: true,
      scene: { flags: {} },
      level: { flags: {} },
      stage: { worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 }, pivot: { x: 800, y: 500 }, scale: { x: 1 } },
      app: { renderer: { screen: { x: 0, y: 0, width: 1600, height: 1000 } } },
      tokens: { highlightObjects: false, placeables: [inViewTok, farTok, farControlled, farMoving] },
      tiles: { placeables: [] },
      lighting: { placeables: [] },
      sounds: { placeables: [] },
      notes: { placeables: [] },
      walls: { placeables: [] },
      controls: { doors: { children: [] } },
      effects: { lightSources: new Set(), darknessSources: new Set() }
    };

    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfAutoCulling = true;
    updateStandardSceneCulling();

    assert.equal(inViewTok.mesh.renderable, true, "on-screen token mesh stays renderable");
    assert.equal(farTok.mesh.renderable, false, "off-screen filtered token mesh is culled");
    assert.equal(farControlled.mesh.renderable, true, "controlled token mesh is never culled");
    assert.equal(farMoving.mesh.renderable, true, "moving token mesh is never culled");
    assert.equal(perfStats.autoCulledTokenMeshes, 1);

    restoreAllStandardCulling();
    assert.equal(farTok.mesh.renderable, true, "restoreAllStandardCulling restores token mesh");
  } finally {
    globalThis.canvas = prevCanvas;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfAutoCulling = prevAuto;
  }
});

test("isBatchableWall accepts sprite-backed walls and rejects walls with custom children or vector graphics", async () => {
  const { isBatchableWall } = await import("../scripts/perf-gpu.mjs");
  const makeSprite = () => ({ destroyed: false, visible: true, renderable: true, worldAlpha: 1 });
  const bg = makeSprite(), sp = makeSprite(), endA = makeSprite(), endB = makeSprite();
  const line = { destroyed: false, visible: true, renderable: true, worldAlpha: 1, geometry: { graphicsData: [] }, children: [bg, sp] };
  const endpoints = { destroyed: false, visible: true, renderable: true, worldAlpha: 1, geometry: { graphicsData: [] }, children: [endA, endB] };
  const wall = {
    destroyed: false, visible: true, renderable: true, worldAlpha: 1,
    line, endpoints, directionIcon: null,
    _blLineBg: bg, _blLineSprite: sp, _blEndA: endA, _blEndB: endB,
    children: [line, endpoints]
  };
  assert.equal(isBatchableWall(wall), true);

  // Custom child disables batching for that wall
  wall.children.push({ destroyed: false, visible: true, renderable: true, worldAlpha: 1 });
  assert.equal(isBatchableWall(wall), false);
  wall.children.pop();

  // Vector graphicsData disables batching for that wall
  line.geometry.graphicsData.push({});
  assert.equal(isBatchableWall(wall), false);
});

test("shouldThrottleOffscreenTokenAnim throttles far off-screen mid-animation frames but preserves final, controlled, vision, and lit-in-view frames", async () => {
  const { shouldThrottleOffscreenTokenAnim } = await import("../scripts/perf-cpu.mjs");
  const vp = { minX: 0, maxX: 1600, minY: 0, maxY: 1000 };
  const midCtx = { duration: 400, time: 120 };
  const endCtx = { duration: 400, time: 400 };
  const baseTok = { x: 6000, y: 6000, w: 140, h: 140, controlled: false, hover: false, isPreview: false, vision: { active: false }, light: { radius: 0 } };

  // Far off-screen within 95ms window -> throttled
  assert.equal(shouldThrottleOffscreenTokenAnim(baseTok, { x: 6050 }, midCtx, vp, 1000, 1040), true);
  // Past 95ms window -> allowed (~10Hz)
  assert.equal(shouldThrottleOffscreenTokenAnim(baseTok, { x: 6050 }, midCtx, vp, 1000, 1100), false);
  // Final frame -> never throttled
  assert.equal(shouldThrottleOffscreenTokenAnim(baseTok, { x: 6050 }, endCtx, vp, 1000, 1010), false);
  // Controlled or active vision -> never throttled
  assert.equal(shouldThrottleOffscreenTokenAnim({ ...baseTok, controlled: true }, { x: 6050 }, midCtx, vp, 1000, 1020), false);
  assert.equal(shouldThrottleOffscreenTokenAnim({ ...baseTok, vision: { active: true } }, { x: 6050 }, midCtx, vp, 1000, 1020), false);
  // Token entering viewport or light reaching viewport -> never throttled
  assert.equal(shouldThrottleOffscreenTokenAnim(baseTok, { x: 1500, y: 500 }, midCtx, vp, 1000, 1020), false);
  assert.equal(shouldThrottleOffscreenTokenAnim({ ...baseTok, x: 1900, y: 500, light: { radius: 500 } }, { x: 1900 }, midCtx, vp, 1000, 1020), false);
});

test("updateStandardSceneCulling culls off-screen Drawing shapes in PrimaryCanvasGroup and restores them cleanly", async () => {
  const { updateStandardSceneCulling, restoreAllStandardCulling } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG, perfStats } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevAuto = PERF_CONFIG.perfAutoCulling;
  try {
    const makeDrawing = (x, y, extra = {}) => ({
      x, y, w: 120, h: 120,
      controlled: false, hover: false, isPreview: false,
      document: { x, y, shape: { width: 120, height: 120 }, rotation: 0 },
      shape: { destroyed: false, renderable: true, canvasBounds: { x, y, width: 120, height: 120 } },
      ...extra
    });
    const d1 = makeDrawing(400, 400);
    const d2 = makeDrawing(800, 500);
    const dFar1 = makeDrawing(7500, 7500);
    const dFarCtrl = makeDrawing(8000, 8000, { controlled: true });

    globalThis.canvas = {
      ready: true,
      scene: { flags: {} },
      level: { flags: {} },
      stage: { worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 }, pivot: { x: 800, y: 500 }, scale: { x: 1 } },
      app: { renderer: { screen: { x: 0, y: 0, width: 1600, height: 1000 } } },
      tokens: { placeables: [] },
      tiles: { placeables: [] },
      drawings: { highlightObjects: false, placeables: [d1, d2, dFar1, dFarCtrl] },
      lighting: { placeables: [] },
      sounds: { placeables: [] },
      notes: { placeables: [] },
      walls: { placeables: [] },
      controls: { doors: { children: [] } },
      effects: { lightSources: new Set(), darknessSources: new Set() }
    };

    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfAutoCulling = true;
    updateStandardSceneCulling();

    assert.equal(d1.shape.renderable, true);
    assert.equal(dFar1.shape.renderable, false, "off-screen drawing shape is culled");
    assert.equal(dFarCtrl.shape.renderable, true, "controlled drawing shape stays renderable");
    assert.equal(perfStats.autoCulledDrawings, 1);

    restoreAllStandardCulling();
    assert.equal(dFar1.shape.renderable, true, "restoreAllStandardCulling restores drawing shape");
  } finally {
    globalThis.canvas = prevCanvas;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfAutoCulling = prevAuto;
  }
});

test("collectMultiplayerUiWidgetTargets discovers Players/CombatTracker and coalesces burst updateUser renders", async () => {
  const { collectMultiplayerUiWidgetTargets, createSheetRenderMerger } = await import("../scripts/perf-sheets.mjs");
  class Players { render() {} }
  class CombatTracker { render() {} }
  const targets = collectMultiplayerUiWidgetTargets({ CONFIG: { ui: { players: Players, combat: CombatTracker } } });
  assert.deepEqual(targets.map(t => t.path), ["CONFIG.ui.players", "CONFIG.ui.combat"]);

  let mergedCount = 0;
  let releaseFirst;
  let rawCalls = 0;
  const merger = createSheetRenderMerger({
    isEnabled: () => true,
    shouldDeferMinimized: () => false,
    allowUpdateUser: true,
    onMerged: () => { mergedCount++; }
  });
  const widget = {
    rendered: true,
    minimized: false,
    render(opts, extra) {
      return merger.render(widget, () => {
        rawCalls++;
        if (rawCalls === 1) return new Promise(r => { releaseFirst = () => r(widget); });
        return Promise.resolve(widget);
      }, opts, extra);
    }
  };
  const p1 = widget.render({ renderContext: "updateUser" });
  const p2 = widget.render({ renderContext: "updateUser" });
  const p3 = widget.render({ renderContext: "updateUser" });
  releaseFirst();
  await Promise.all([p1, p2, p3]);
  assert.equal(rawCalls, 2, "burst of 3 concurrent updateUser renders coalesced into 2 (in-flight + 1 trailing)");
  assert.equal(mergedCount, 2);
});

test("shouldThrottleAnimInitializeSources scales distance and window on heavy wall scenes", () => {
  const prevCanvas = globalThis.canvas;
  globalThis.canvas = { grid: { size: 140 } };
  try {
    const tok = { document: { x: 165, y: 100 }, hasLimitedSourceAngle: false };
    const heavyState = { lastMs: 1000, lastX: 100, lastY: 100, lastCostMs: 4.0 };
    // 65px moved (< 100.8px) and 50ms elapsed (< 64ms) -> throttled on heavy wall scene
    assert.equal(
      shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 165 }, context: { time: 50, duration: 400 } }, heavyState, 1050),
      true
    );
    // Elapsed >= 64ms -> allow refresh
    assert.equal(
      shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 165 }, context: { time: 100, duration: 400 } }, heavyState, 1066),
      false
    );
    // Jump >= 101px -> allow refresh immediately
    tok.document.x = 210;
    assert.equal(
      shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 210 }, context: { time: 50, duration: 400 } }, heavyState, 1020),
      false
    );
  } finally {
    globalThis.canvas = prevCanvas;
  }
});

test("pruneUnchangedTokenVisibility Fast path 1 handles vision-5e basicSight Infinity on far hidden tokens", () => {
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const rfFar = new Set(["refreshVisibility"]);
  const rfNear = new Set(["refreshVisibility"]);
  const farTok = {
    visible: false, controlled: false, isPreview: false,
    document: { hidden: false },
    mesh: { visible: false, destroyed: false },
    bounds: { x: 5000, y: 5000, width: 140, height: 140 },
    renderFlags: rfFar,
    _detectionLevel: 0,
    _detectionFilter: null,
    detectionFilter: null
  };
  const nearTok = {
    visible: false, controlled: false, isPreview: false,
    document: { hidden: false },
    mesh: { visible: false, destroyed: false },
    bounds: { x: 200, y: 100, width: 140, height: 140 },
    renderFlags: rfNear,
    _detectionLevel: 0,
    _detectionFilter: null,
    detectionFilter: null
  };
  globalThis.game = { user: { isGM: false } };
  globalThis.canvas = {
    environment: { globalLightSource: { active: false } },
    visibility: { tokenVision: true },
    effects: {
      visionSources: [{
        active: true,
        data: { x: 100, y: 100, radius: 600 },
        object: {
          document: {
            detectionModes: {
              basicSight: { range: Infinity, enabled: true },
              darkvision: { range: 60, enabled: true },
              hearing: { range: 22.5, enabled: true }
            }
          },
          getLightRadius: (r) => r * 28
        }
      }],
      lightSources: []
    },
    tokens: { placeables: [farTok, nearTok] }
  };
  try {
    const skipped = pruneUnchangedTokenVisibility();
    assert.equal(skipped, 1, "far hidden vision-5e token outside vision/hearing range is safely pruned");
    assert.equal(rfFar.has("refreshVisibility"), false);
    assert.equal(rfNear.has("refreshVisibility"), true, "near token inside range is NOT pruned");
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
  }
});

test("collectUnuploadedStaticTileBaseTextures selects largest unuploaded static tiles within budget", async () => {
  const { collectUnuploadedStaticTileBaseTextures } = await import("../scripts/perf-auto.mjs");
  const btSmall = { valid: true, realWidth: 512, realHeight: 512, mipmap: 0, _glTextures: {} };
  const btBig = { valid: true, realWidth: 4096, realHeight: 4096, mipmap: 0, _glTextures: {} };
  const btUploaded = { valid: true, realWidth: 4096, realHeight: 4096, mipmap: 0, _glTextures: { 1: {} } };
  const btVideo = { valid: true, realWidth: 768, realHeight: 768, mipmap: 0, _glTextures: {}, resource: { source: { tagName: "VIDEO" } } };
  const tiles = [
    { mesh: { texture: { baseTexture: btSmall } } },
    { mesh: { texture: { baseTexture: btUploaded } } },
    { mesh: { texture: { baseTexture: btVideo } } },
    { mesh: { texture: { baseTexture: btBig } } }
  ];
  const list = collectUnuploadedStaticTileBaseTextures(tiles, 100 * 1024 * 1024);
  assert.equal(list.length, 2);
  assert.equal(list[0].bt, btBig, "largest unuploaded static tile is queued first");
  assert.equal(list[1].bt, btSmall);
});

test("updateStandardSceneCulling syncs culling of empyrea-parallax aux sprites with their tiles", async () => {
  const { updateStandardSceneCulling, restoreAllStandardCulling } = await import("../scripts/perf-auto.mjs");
  const prevCanvas = globalThis.canvas;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevAuto = PERF_CONFIG.perfAutoCulling;
  const tiles = [];
  const primaryChildren = [];
  for (let i = 0; i < 14; i++) {
    const offscreen = i >= 2;
    const x = offscreen ? 9000 + i * 200 : 100 + i * 50;
    const mesh = { renderable: true, canvasBounds: { x, y: 100, width: 100, height: 100 } };
    tiles.push({ id: `t${i}`, mesh, document: { x, y: 100, width: 100, height: 100 } });
    primaryChildren.push({ name: `empyrea-parallax-shadow:t${i}`, renderable: true });
  }
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfAutoCulling = true;
  globalThis.canvas = {
    ready: true,
    scene: { flags: {} },
    level: { flags: {} },
    stage: { pivot: { x: 200, y: 200 }, scale: { x: 1 }, worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } },
    app: { renderer: { screen: { x: 0, y: 0, width: 800, height: 600 } } },
    primary: { children: primaryChildren },
    tiles: { placeables: tiles, highlightObjects: false },
    drawings: { placeables: [] },
    tokens: { placeables: [] },
    lighting: { placeables: [] },
    sounds: { placeables: [] },
    notes: { placeables: [] },
    controls: { doors: { children: [] } },
    walls: { placeables: [] },
    effects: { lightSources: [], darknessSources: [] }
  };
  try {
    updateStandardSceneCulling();
    assert.equal(primaryChildren[0].renderable, true, "in-view shadow stays renderable");
    assert.equal(primaryChildren[5].renderable, false, "off-screen tile shadow is culled");
    restoreAllStandardCulling();
    assert.equal(primaryChildren[5].renderable, true, "shadow restored cleanly");
  } finally {
    globalThis.canvas = prevCanvas;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfAutoCulling = prevAuto;
  }
});

test("pruneOrDeleteLevelDocs survives concurrent cascade Wall deletion (does not exist race)", async () => {
  const { pruneOrDeleteLevelDocs } = await import("../scripts/spatial-codec.mjs");
  const liveWalls = new Map([["w100000001", {}], ["w100000002", {}], ["w100000003", {}]]);
  const deletedBatches = [];
  let attempt = 0;
  const scene = {
    getEmbeddedCollection: () => liveWalls,
    async deleteEmbeddedDocuments(docName, ids) {
      attempt++;
      if (attempt === 1) {
        // Simulate Token Attacher / Mass Edit async cascade deleting w100000002 on the server mid-flight
        liveWalls.delete("w100000002");
        throw new Error('Wall "w100000002" does not exist!');
      }
      deletedBatches.push([...ids]);
      for (const id of ids) liveWalls.delete(id);
    }
  };
  await pruneOrDeleteLevelDocs(scene, "Wall", ["w100000001", "w100000002", "w100000003"]);
  assert.equal(liveWalls.size, 0, "all remaining live walls were cleanly deleted after cascade race");
  assert.deepEqual(deletedBatches, [["w100000001", "w100000003"]]);
});

test("syncTextureLoaderCacheTtl lowers 15-min TextureLoader.CACHE_TTL and restores cleanly when disabled", async () => {
  const { syncTextureLoaderCacheTtl, _resetTextureCacheTtlForTests } = await import("../scripts/perf-auto.mjs");
  const prevFoundry = globalThis.foundry;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevVram = PERF_CONFIG.perfVramCleanup;
  const TL = { CACHE_TTL: 900_000 };
  globalThis.foundry = { canvas: { TextureLoader: TL } };
  _resetTextureCacheTtlForTests();
  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfVramCleanup = true;
    assert.equal(syncTextureLoaderCacheTtl(), 120_000);
    assert.equal(TL.CACHE_TTL, 120_000);

    // Disable -> restores original 15-min TTL
    PERF_CONFIG.perfVramCleanup = false;
    assert.equal(syncTextureLoaderCacheTtl(), 900_000);
    assert.equal(TL.CACHE_TTL, 900_000);

    // Respect stricter external TTL (e.g. 30s)
    TL.CACHE_TTL = 30_000;
    PERF_CONFIG.perfVramCleanup = true;
    assert.equal(syncTextureLoaderCacheTtl(), 30_000);
    assert.equal(TL.CACHE_TTL, 30_000);
  } finally {
    _resetTextureCacheTtlForTests();
    globalThis.foundry = prevFoundry;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfVramCleanup = prevVram;
  }
});

test("createClosedSheetReleaser detaches closed ActorSheet _sheet to prevent v14 DOM retention and cancels on reopen", async () => {
  const { createClosedSheetReleaser } = await import("../scripts/perf-sheets.mjs");
  let released = 0;
  const releaser = createClosedSheetReleaser({
    isEnabled: () => true,
    delayMs: 25,
    onReleased: () => { released++; }
  });
  const docA = { documentName: "Actor", apps: {}, _sheet: null };
  const sheetA = { id: "sheetA", rendered: false, state: 0, element: { isConnected: false }, document: docA };
  docA._sheet = sheetA;

  const docB = { documentName: "Item", apps: {}, _sheet: null };
  const sheetB = { id: "sheetB", rendered: false, state: 0, element: { isConnected: false }, document: docB };
  docB._sheet = sheetB;

  assert.equal(releaser.schedule(sheetA), true);
  assert.equal(releaser.schedule(sheetB), true);
  // Reopen sheetB before timer fires -> cancel must prevent release
  sheetB.rendered = true;
  releaser.cancel(sheetB);

  await new Promise((r) => setTimeout(r, 55));
  assert.equal(docA._sheet, null, "closed Actor sheet was detached for GC");
  assert.equal(docB._sheet, sheetB, "reopened Item sheet stayed attached");
  assert.equal(released, 1);
  releaser.clearAll();
});

test("patchCompatibilityWarningDedup runs first warning once and skips repeated stack-capturing calls", async () => {
  const { patchCompatibilityWarningDedup, _resetCompatWarnDedupForTests } = await import("../scripts/perf-cpu.mjs");
  const { activePatches } = await import("../scripts/perf-patcher.mjs");
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  let coreCalls = 0;
  const utils = {
    logCompatibilityWarning(msg, opts) {
      coreCalls++;
      return `${msg}:${opts?.mode ?? ""}`;
    }
  };
  globalThis.foundry = { utils };
  globalThis.libWrapper = {
    register(_mod, _target, fn) {
      const orig = utils.logCompatibilityWarning;
      utils.logCompatibilityWarning = function (...args) {
        return fn.call(this, orig.bind(this), ...args);
      };
      return 9991;
    },
    unregister() {}
  };
  _resetCompatWarnDedupForTests();
  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    assert.equal(patchCompatibilityWarningDedup(), true);
    utils.logCompatibilityWarning("TokenDocument#document is deprecated", { since: 12 });
    utils.logCompatibilityWarning("TokenDocument#document is deprecated", { since: 12 });
    utils.logCompatibilityWarning("TokenDocument#document is deprecated", { since: 12 });
    assert.equal(coreCalls, 1, "repeated deprecation warnings are deduplicated after the first call");
    // ERROR mode (mode=2) is never suppressed
    utils.logCompatibilityWarning("TokenDocument#document is deprecated", { since: 12, mode: 2 });
    assert.equal(coreCalls, 2, "ERROR mode warnings are never suppressed");
  } finally {
    activePatches.delete("cpu:compatWarnDedup");
    _resetCompatWarnDedupForTests();
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});
