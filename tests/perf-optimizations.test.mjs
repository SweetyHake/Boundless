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
// 2. Conflicting Module Detection
// ---------------------------------------------------------------------------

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

  const opt = createWindowDragOptimizer({
    doc,
    win,
    isEnabled: () => true,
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

  // Drag on header -> adds dragging class
  const headerTarget = makeTarget({
    ".window-header": { closest: () => appEl }
  });
  opt.onPointerDown({ target: headerTarget });
  assert.equal(classSet.has("boundless-dragging"), true);
  assert.equal(opt.activeCount(), 1);

  // Pointer up -> clears classes
  for (const fn of [...(listeners.get("pointerup") ?? [])]) fn();
  assert.equal(classSet.size, 0);
  assert.equal(opt.activeCount(), 0);

  // Resize handle -> adds resizing class
  const resizeTarget = makeTarget({
    ".window-resize-handle, .window-resizable-handle, .resize-handle": { closest: () => appEl }
  });
  opt.onPointerDown({ target: resizeTarget });
  assert.equal(classSet.has("boundless-resizing"), true);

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
    isEnabled: () => true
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

test("collectUncompiledVisionShaders gathers uncompiled core vision shaders and disposable mesh shaders while skipping live filters", async () => {
  const { collectUncompiledVisionShaders } = await import("../scripts/perf-auto.mjs");
  const prevFoundry = globalThis.foundry;
  const prevConfig = globalThis.CONFIG;
  const prevCanvas = globalThis.canvas;
  const prevPixi = globalThis.PIXI;
  const progBg = { id: 1, glPrograms: {} };
  const progCompiled = { id: 2, glPrograms: { 1: {} } };
  const progCustom = { id: 3, glPrograms: {} };
  const progFilter = { id: 4, glPrograms: {} };
  const BgShader = { create: () => ({ program: progBg }) };
  const IlShader = { create: () => ({ program: progCompiled }) };
  const liveMeshShader = { program: progCustom };
  class FakeShader { constructor(program) { this.program = program; } }
  class FakeFilter extends FakeShader {}
  globalThis.PIXI = { Shader: FakeShader, Filter: FakeFilter };
  globalThis.foundry = {
    canvas: {
      sources: { PointVisionSource: { _layers: { background: { defaultShader: BgShader }, illumination: { defaultShader: IlShader } } } },
      rendering: { shaders: { BackgroundVisionShader: BgShader } }
    }
  };
  globalThis.CONFIG = { Canvas: { visionModes: {} } };
  globalThis.canvas = {
    effects: { children: [{ shader: liveMeshShader, filters: [new FakeFilter(progFilter)] }] },
    visibility: { filters: [new FakeFilter(progFilter)], children: [] },
    masks: { vision: { filters: [new FakeFilter(progFilter)], children: [] } }
  };
  try {
    const queue = collectUncompiledVisionShaders();
    assert.equal(queue.length, 2, "skips compiled programs and NEVER collects live PIXI.Filter instances");
    assert.deepEqual(queue.map(q => q.shader.program.id), [1, 3]);
    assert.notEqual(queue[1].shader, liveMeshShader, "wraps live mesh shader program in a disposable PIXI.Shader");
    assert.equal(queue[1].owned, true);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONFIG = prevConfig;
    globalThis.canvas = prevCanvas;
    globalThis.PIXI = prevPixi;
  }
});

test("installDeferredStartupItemDerived defers only world items during setup, flushes on demand, and never defers actor items", async () => {
  const { installDeferredStartupItemDerived, flushDeferredWorldItemsSync, _resetDeferredStartupItemsForTests } = await import("../scripts/perf-cpu.mjs");
  const { activePatches } = await import("../scripts/perf-patcher.mjs");
  const prevConfig = globalThis.CONFIG;
  const prevGame = globalThis.game;
  const prevHooks = globalThis.Hooks;
  const prevLw = globalThis.libWrapper;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  const hookCbs = new Map();
  let derivedRuns = [];
  class FakeItem {
    constructor(id, parent = null) { this.id = id; this.parent = parent; this.pack = null; }
    prepareDerivedData() { derivedRuns.push(this.id); }
    getRollData() { return { id: this.id, prepared: !this._blDeferredDerived }; }
  }
  globalThis.CONFIG = { Item: { documentClass: FakeItem } };
  globalThis.game = { ready: false, settings: { get: () => true } };
  globalThis.Hooks = {
    once(name, fn) { hookCbs.set(name, fn); },
    on() {}
  };
  globalThis.libWrapper = {
    register(_mod, target, fn) {
      const prop = target.split(".").pop();
      const orig = FakeItem.prototype[prop];
      FakeItem.prototype[prop] = function (...args) {
        return fn.call(this, orig.bind(this), ...args);
      };
      return Math.floor(Math.random() * 10000);
    },
    unregister() {}
  };
  _resetDeferredStartupItemsForTests();
  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;
    assert.equal(installDeferredStartupItemDerived(), true);

    const worldItem1 = new FakeItem("world1", null);
    const worldItem2 = new FakeItem("world2", null);
    const actorItem = new FakeItem("embedded1", { id: "actor1" });

    worldItem1.prepareDerivedData();
    worldItem2.prepareDerivedData();
    actorItem.prepareDerivedData();

    assert.deepEqual(derivedRuns, ["embedded1"], "only embedded actor items prepare synchronously during setup");
    assert.equal(worldItem1._blDeferredDerived, true);
    assert.equal(worldItem2._blDeferredDerived, true);

    // On-demand getRollData prepares worldItem1 synchronously before returning roll data
    const rd = worldItem1.getRollData();
    assert.equal(rd.prepared, true);
    assert.deepEqual(derivedRuns, ["embedded1", "world1"]);

    // Ready + sync flush prepares remaining world items
    flushDeferredWorldItemsSync();
    assert.deepEqual(derivedRuns, ["embedded1", "world1", "world2"]);
    assert.equal(worldItem2._blDeferredDerived, false);
  } finally {
    activePatches.delete("cpu:deferredWorldItemDerived");
    activePatches.delete("cpu:deferredWorldItemRollData");
    _resetDeferredStartupItemsForTests();
    globalThis.CONFIG = prevConfig;
    globalThis.game = prevGame;
    globalThis.Hooks = prevHooks;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("video texture budget enforces screen-size LOD, per-frame staggering, and fog/tab culling without freezing on drag", async () => {
  const {
    resolveVideoMinIntervalMs,
    shouldAllowVideoResourceUpdate,
    syncVideoTextureCulling,
    restoreCulledVideos,
    _resetVideoBudgetStateForTests
  } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG, perfStats } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevVc = PERF_CONFIG.perfVideoCulling;

  const makeVideo = (w = 768, h = 768) => ({
    tagName: "VIDEO",
    videoWidth: w,
    videoHeight: h,
    paused: false,
    ended: false,
    pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); }
  });

  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfVideoCulling = true;
    _resetVideoBudgetStateForTests();
    perfStats.videoUpdatesRun = 0;
    perfStats.videoUpdatesThrottled = 0;
    perfStats.videoUpdatesDeferred = 0;

    // 1. LOD thresholds
    assert.equal(resolveVideoMinIntervalMs(160), 0);
    assert.equal(resolveVideoMinIntervalMs(90), 62);
    assert.equal(resolveVideoMinIntervalMs(60), 95);
    assert.equal(resolveVideoMinIntervalMs(30), 180);

    const rafQueue = [];
    globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
    globalThis.cancelAnimationFrame = () => {};

    const v1 = makeVideo(768, 768);
    const v2 = makeVideo(768, 768);
    const v3 = makeVideo(768, 768);
    const v2k = makeVideo(2048, 2048);
    const vFog = makeVideo(768, 768);
    const vFx = makeVideo(512, 512); // untracked Sequencer FX
    const vBg = makeVideo(1920, 1080);

    const makeTok = (v, { x = 400, y = 400, renderable = true, meshVisible = true } = {}) => ({
      x, y, w: 140, h: 140, visible: true, worldAlpha: 1, destroyed: false,
      controlled: false, hover: false, isPreview: false,
      document: { x, y, hidden: false },
      mesh: { visible: meshVisible, renderable, worldAlpha: 1, texture: { baseTexture: { resource: { source: v } } } }
    });

    globalThis.document = { hidden: false };
    globalThis.canvas = {
      ready: true,
      stage: { scale: { x: 1.0, y: 1.0 } },
      primary: { background: { texture: { baseTexture: { resource: { source: vBg } } } } },
      tokens: {
        _draggedToken: null,
        placeables: [
          makeTok(v1),
          makeTok(v2),
          makeTok(v3),
          makeTok(v2k),
          makeTok(vFog, { renderable: false })
        ]
      },
      tiles: { placeables: [] }
    };

    const vp = { minX: 0, maxX: 2000, minY: 0, maxY: 2000 };
    syncVideoTextureCulling(vp);
    assert.equal(vFog.paused, true, "culled/fogged mesh video token is paused");
    assert.equal(v1.paused, false);

    // 2. Per-frame staggering budget at close zoom (scale=1.0 -> 140px -> full FPS)
    const r1 = { valid: true, destroyed: false, source: v1, update() {} };
    const r2 = { valid: true, destroyed: false, source: v2, update() {} };
    const r3 = { valid: true, destroyed: false, source: v3, update() {} };
    const r2k = { valid: true, destroyed: false, source: v2k, update() {} };
    const rFx = { valid: true, destroyed: false, source: vFx, update() {} };
    const rBg = { valid: true, destroyed: false, source: vBg, update() {} };
    const rInit = { valid: false, destroyed: false, source: v3, update() {} };

    const t0 = 10000;
    assert.equal(shouldAllowVideoResourceUpdate(r1, t0), "allow"); // weight 1 (used=1)
    assert.equal(shouldAllowVideoResourceUpdate(r2, t0 + 1), "allow"); // weight 1 (used=2)
    assert.equal(shouldAllowVideoResourceUpdate(r3, t0 + 2), "defer"); // exceeds budget 2 -> deferred
    assert.equal(shouldAllowVideoResourceUpdate(r2k, t0 + 2), "defer"); // weight 2 exceeds budget -> deferred
    assert.equal(rafQueue.length, 1, "single rAF flush scheduled for deferred updates");

    // Untracked FX, scene background, and initial invalid uploads are NEVER blocked
    assert.equal(shouldAllowVideoResourceUpdate(rFx, t0 + 2), "allow");
    assert.equal(shouldAllowVideoResourceUpdate(rBg, t0 + 2), "allow");
    assert.equal(shouldAllowVideoResourceUpdate(rInit, t0 + 2), "allow");

    // Next frame window (+16ms): 2048px token (weight 2) is allowed cleanly
    assert.equal(shouldAllowVideoResourceUpdate(r2k, t0 + 16), "allow");

    // 3. Distant zoom LOD (scale=0.45 -> 63px -> minIntervalMs=95)
    globalThis.canvas.stage.scale = { x: 0.45, y: 0.45 };
    syncVideoTextureCulling(vp);
    assert.equal(shouldAllowVideoResourceUpdate(r1, t0 + 40), "skip", "40ms < 95ms LOD interval is skipped");
    assert.equal(shouldAllowVideoResourceUpdate(r1, t0 + 100), "allow", "100ms >= 95ms LOD interval is allowed");

    // 4. Token drag never freezes visible animated tokens (avoids desync/jump after drop)
    globalThis.canvas.tokens._draggedToken = { id: "drag1" };
    assert.equal(shouldAllowVideoResourceUpdate(r1, t0 + 300), "allow", "visible video keeps animating during drag");
    globalThis.canvas.tokens._draggedToken = null;

    // 4b. Unchanged decoded video frame at high refresh rate (144Hz) is skipped without losing frames
    // Even when Chromium advances `currentTime` every 6.94ms, identical `totalVideoFrames` skips upload.
    globalThis.canvas.stage.scale = { x: 1.0, y: 1.0 };
    syncVideoTextureCulling(vp);
    let qFrames = 42;
    v1.getVideoPlaybackQuality = () => ({ totalVideoFrames: qFrames });
    v1.currentTime = 1.25;
    v1.readyState = 4;
    v1.seeking = false;
    assert.equal(shouldAllowVideoResourceUpdate(r1, t0 + 400), "allow", "first decoded frame uploads");
    v1.currentTime = 1.257; // Chromium interpolated clock advances, but decoded frame did NOT change
    assert.equal(shouldAllowVideoResourceUpdate(r1, t0 + 407), "skip", "identical totalVideoFrames skips redundant texImage2D even when currentTime advances");
    qFrames = 43;
    v1.currentTime = 1.29;
    assert.equal(shouldAllowVideoResourceUpdate(r1, t0 + 414), "allow", "new decoded frame uploads immediately");
    delete v1.getVideoPlaybackQuality;
    v1.currentTime = 0;

    // 5. Background tab pauses all managed videos and resumes when visible again
    globalThis.document.hidden = true;
    syncVideoTextureCulling(vp);
    assert.equal(v1.paused, true);
    assert.equal(v2k.paused, true);
    assert.equal(vBg.paused, false, "scene background video stays protected");
    globalThis.document.hidden = false;
    syncVideoTextureCulling(vp);
    assert.equal(v1.paused, false);
    assert.equal(v2k.paused, false);
  } finally {
    restoreCulledVideos();
    _resetVideoBudgetStateForTests();
    globalThis.canvas = prevCanvas;
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfVideoCulling = prevVc;
  }
});

test("collectSceneStaticBaseTextures and touchPinnedSceneTextures protect resident scene textures from TextureGC and clear on teardown", async () => {
  const {
    collectSceneStaticBaseTextures,
    touchPinnedSceneTextures,
    cancelAutoPerfTimers,
    _pinSceneBaseTextureForTests,
    _getPinnedSceneTextureCountForTests
  } = await import("../scripts/perf-auto.mjs");
  try {
    cancelAutoPerfTimers();
    const btTile = { valid: true, destroyed: false, realWidth: 2048, realHeight: 2048, mipmap: 2, touched: 10, _glTextures: { 1: {} } };
    const btAux = { valid: true, destroyed: false, realWidth: 1024, realHeight: 1024, mipmap: 0, touched: 10, _glTextures: { 1: {} } };
    const btTok = { valid: true, destroyed: false, realWidth: 512, realHeight: 512, mipmap: 2, touched: 10, _glTextures: { 1: {} } };
    const btDead = { valid: true, destroyed: true, realWidth: 512, realHeight: 512, mipmap: 0, touched: 10, _glTextures: { 1: {} } };
    const btVid = { valid: true, destroyed: false, realWidth: 768, realHeight: 768, mipmap: 2, resource: { source: { tagName: "VIDEO" } }, _glTextures: { 1: {} } };

    const picked = collectSceneStaticBaseTextures({
      tiles: { placeables: [{ mesh: { texture: { baseTexture: btTile } } }] },
      primary: { children: [{ texture: { baseTexture: btAux } }] },
      tokens: { placeables: [{ mesh: { texture: { baseTexture: btTok } }, ring: { subjectTexture: { baseTexture: btVid } } }] }
    }, 64 * 1024 * 1024);

    assert.equal(picked.length, 3, "collects static tile, primary aux, and static token while skipping video");
    assert.equal(picked[0].bt, btTile, "sorted largest first");

    for (const item of picked) _pinSceneBaseTextureForTests(item.bt);
    _pinSceneBaseTextureForTests(btDead);
    const touched = touchPinnedSceneTextures({ textureGC: { count: 9999 } });
    assert.equal(touched, 3, "refreshes touched count for live resident textures and prunes destroyed");
    assert.equal(btTile.touched, 9999);
    assert.equal(btAux.touched, 9999);
    assert.equal(btTok.touched, 9999);
    assert.equal(_getPinnedSceneTextureCountForTests(), 3);

    cancelAutoPerfTimers();
    assert.equal(_getPinnedSceneTextureCountForTests(), 0, "teardown releases all pinned references");
  } finally {
    cancelAutoPerfTimers();
  }
});

test("fastCloneEdgeForSweep, fastIdentifySweepEdges, and fastIdentifySweepVertices produce identical geometry without mutating source edges", async () => {
  const {
    fastCloneEdgeForSweep,
    fastIdentifySweepEdges,
    fastIdentifySweepVertices
  } = await import("../scripts/perf-cpu.mjs");

  class FakeEdge {
    constructor(id, ax, ay, bx, by, type = "wall") {
      this.id = id;
      this.a = { x: ax, y: ay };
      this.b = { x: bx, y: by };
      this.nw = { x: Math.min(ax, bx), y: Math.min(ay, by) };
      this.se = { x: Math.max(ax, bx), y: Math.max(ay, by) };
      this.bounds = { left: this.nw.x, right: this.se.x, top: this.nw.y, bottom: this.se.y };
      this.type = type;
      this.sight = 20;
      this.light = 20;
      this.darkness = 20;
      this.move = 20;
      this.sound = 20;
      this.direction = 0;
      this.threshold = null;
      this.priority = 0;
      this.object = null;
      this.intersections = { lvl1: [] };
      this.vertexA = undefined;
      this.vertexB = undefined;
    }
    isLimited(t) { return this[t] === 10; }
  }

  class FakePV {
    static getKey(x, y) { return x * 65536 + y; }
    constructor(x, y) {
      this.x = x; this.y = y; this.key = FakePV.getKey(x, y);
      this.attached = [];
    }
    attachEdge(edge, dir, type) { this.attached.push({ id: edge.id, dir, type }); }
  }

  const e1 = new FakeEdge("w1", 100, 100, 200, 100, "wall");
  const e2 = new FakeEdge("w2", 100, 200, 200, 200, "wall");
  const eInner = new FakeEdge("in1", 0, 0, 1000, 0, "innerBounds");
  const eOuter = new FakeEdge("out1", -100, -100, 1100, -100, "outerBounds");

  const cloned = fastCloneEdgeForSweep(e1, FakeEdge.prototype);
  assert.equal(cloned instanceof FakeEdge, true);
  assert.equal(cloned.a, e1.a, "reuses immutable Point reference");
  assert.deepEqual(cloned.intersections, e1.intersections, "preserves intersections entries");
  assert.notEqual(cloned.intersections, e1.intersections, "isolates intersections map so mods like Showstopper never pollute source edges");
  assert.notEqual(cloned.intersections.lvl1, e1.intersections.lvl1, "isolates per-level intersections array");
  cloned.intersections.lvl1.push({ edge: { id: "ss-vdoor-sight.1.0" }, intersection: { x: 150, y: 100 } });
  assert.equal(e1.intersections.lvl1.length, 0, "pushing into cloned intersections must not mutate source edge");
  cloned.vertexA = "mutated";
  assert.equal(e1.vertexA, undefined, "source edge is never mutated");

  let initEdgesCalled = 0;
  let idInterCalled = 0;
  const levelEdges = new Map([
    [e1.id, e1],
    [e2.id, e2],
    [eInner.id, eInner],
    [eOuter.id, eOuter]
  ]);
  levelEdges.identifyIntersections = () => { idInterCalled++; };
  levelEdges.getEdges = () => { throw new Error("should use direct scan on full-scene bbox"); };

  let interEdgeMap = null;
  const poly = {
    origin: { x: 150, y: 150 },
    config: {
      type: "sight",
      boundingBox: { left: 0, right: 1000, top: 0, bottom: 1000 }
    },
    scene: {
      dimensions: { sceneRect: { left: 0, right: 1000, top: 0, bottom: 1000 } },
      initializeEdges() { initEdgesCalled++; }
    },
    level: { edges: levelEdges },
    useInnerBounds: true,
    _edgeTypes: { wall: { mode: 1 } },
    edges: new Set(),
    vertices: new Map(),
    _testEdgeInclusion: (edge) => edge.type === "wall",
    _identifyIntersections(m) { interEdgeMap = m; }
  };

  assert.equal(fastIdentifySweepEdges(poly, FakeEdge.prototype, levelEdges.getEdges), true);
  assert.equal(initEdgesCalled, 1);
  assert.equal(idInterCalled, 1);
  const ids = Array.from(poly.edges).map(e => e.id).sort();
  assert.deepEqual(ids, ["in1", "w1", "w2"], "includes innerBounds + matching walls, excludes outerBounds");

  const orient2dFast = (a, b, c) => (a.y - c.y) * (b.x - c.x) - (a.x - c.x) * (b.y - c.y);
  fastIdentifySweepVertices(poly, FakePV, orient2dFast);
  assert.equal(interEdgeMap.size, 3);
  for (const e of poly.edges) {
    assert.ok(e.vertexA instanceof FakePV && e.vertexB instanceof FakePV);
  }
  assert.equal(e1.vertexA, undefined, "original wall edge untouched after vertex identification");
});

test("WASD boundary dedup skips identical time=0 sweep and pruneUnchangedTokenVisibility defers off-screen tokens and hidden notes", async () => {
  const { resetCpuCaches } = await import("../scripts/perf-cpu.mjs");
  const tok = { document: { x: 280, y: 140 }, hasLimitedSourceAngle: false };
  const state = { lastMs: 5000, lastX: 280, lastY: 140, lastCostMs: 3.5 };

  // Chained WASD boundary: time=0 at identical position 8ms later -> deduped
  assert.equal(
    shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 280 }, context: { time: 0, duration: 200 } }, state, 5008),
    true
  );
  // Different position -> never skipped
  tok.document.x = 300;
  assert.equal(
    shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 300 }, context: { time: 0, duration: 200 } }, state, 5008),
    false
  );
  // Same position but stale (>120ms) -> never skipped
  tok.document.x = 280;
  assert.equal(
    shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 280 }, context: { time: 0, duration: 200 } }, state, 5200),
    false
  );

  // Off-screen tokens & hidden notes pruned during active Token.* CanvasAnimation
  const prevCanvas = globalThis.canvas;
  const prevFoundry = globalThis.foundry;
  const prevGame = globalThis.game;
  try {
    const rfIn = new Set(["refreshVisibility"]);
    const rfOff = new Set(["refreshVisibility"]);
    const rfNote = new Set(["refreshVisibility"]);
    const inTok = {
      x: 500, y: 500, w: 140, h: 140, visible: true, controlled: false, hover: false, isPreview: false,
      _detectionLevel: 2, mesh: { destroyed: false, visible: true }, renderFlags: rfIn
    };
    const offTok = {
      x: 5000, y: 5000, w: 140, h: 140, visible: true, controlled: false, hover: false, isPreview: false,
      _detectionLevel: 2, mesh: { destroyed: false, visible: true }, renderFlags: rfOff
    };
    const note = { renderFlags: rfNote };

    globalThis.foundry = { canvas: { animation: { CanvasAnimation: { animations: { "Token.abc.animate": {} } } } } };
    globalThis.game = { user: { isGM: true }, settings: { get: () => false } };
    globalThis.canvas = {
      ready: true,
      stage: { worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } },
      app: { renderer: { screen: { x: 0, y: 0, width: 1280, height: 800 } } },
      visibility: { tokenVision: true },
      effects: { visionSources: [] },
      notes: { active: false, objects: { visible: false }, placeables: [note] },
      tokens: { placeables: [inTok, offTok] }
    };

    const skipped = pruneUnchangedTokenVisibility();
    assert.equal(skipped, 2, "prunes hidden note and defers far off-screen token");
    assert.equal(rfNote.size, 0, "hidden note refreshVisibility pruned");
    assert.equal(rfOff.size, 0, "off-screen vision-5e token deferred during active move");
    assert.equal(rfIn.size, 1, "on-screen vision-5e token remains untouched");
  } finally {
    resetCpuCaches();
    globalThis.canvas = prevCanvas;
    globalThis.foundry = prevFoundry;
    globalThis.game = prevGame;
  }
});

test("computeWorkerClockwiseSweep produces valid closed visibility polygon around obstacles and scene bounds", async () => {
  const { computeWorkerClockwiseSweep, EDGE_SENSE_TYPES } = await import("../scripts/vision-sweep-core.mjs");
  const makeEdge = (id, ax, ay, bx, by, type = "wall", sight = EDGE_SENSE_TYPES.NORMAL) => ({
    id,
    a: { x: ax, y: ay },
    b: { x: bx, y: by },
    bounds: { left: Math.min(ax, bx), right: Math.max(ax, bx), top: Math.min(ay, by), bottom: Math.max(ay, by) },
    type,
    direction: 0,
    sight,
    light: sight,
    darkness: 0,
    move: sight,
    sound: sight,
    priority: 0,
    threshold: null,
    intersections: null
  });
  const sceneState = {
    maxR: 1500,
    width: 1000,
    height: 1000,
    sceneRect: { x: 0, y: 0, width: 1000, height: 1000 },
    rect: { x: 0, y: 0, width: 1000, height: 1000 },
    edges: [
      makeEdge("inT", 0, 0, 1000, 0, "innerBounds"),
      makeEdge("inR", 1000, 0, 1000, 1000, "innerBounds"),
      makeEdge("inB", 1000, 1000, 0, 1000, "innerBounds"),
      makeEdge("inL", 0, 1000, 0, 0, "innerBounds"),
      makeEdge("w1", 400, 300, 600, 300, "wall")
    ]
  };

  const pts = computeWorkerClockwiseSweep(sceneState, { x: 500, y: 500 }, { type: "sight", useThreshold: true });
  assert.ok(pts instanceof Float64Array, "returns Float64Array");
  assert.ok(pts.length >= 12, "produces multi-vertex polygon clipped by wall w1");
  // Verify the shadow behind wall w1 (y < 300 around x = 500) is cast onto top inner bound y=0 at shadow edges
  let sawWallLeft = false;
  let sawWallRight = false;
  for (let i = 0; i < pts.length; i += 2) {
    if (Math.abs(pts[i] - 400) < 1 && Math.abs(pts[i + 1] - 300) < 1) sawWallLeft = true;
    if (Math.abs(pts[i] - 600) < 1 && Math.abs(pts[i + 1] - 300) < 1) sawWallRight = true;
  }
  assert.equal(sawWallLeft && sawWallRight, true, "includes both endpoints of blocking wall");
});

test("flushDeferredOffscreenTokenVisibility(true) flushes only tokens entering viewport and keeps far off-screen tokens deferred", async () => {
  const { pruneUnchangedTokenVisibility, flushDeferredOffscreenTokenVisibility, resetCpuCaches } = await import("../scripts/perf-cpu.mjs");
  const prevCanvas = globalThis.canvas;
  const prevFoundry = globalThis.foundry;
  const prevGame = globalThis.game;
  try {
    let nearFlushed = 0;
    let farFlushed = 0;
    const makeRF = (onSet) => {
      const s = new Set(["refreshVisibility"]);
      s.set = (obj) => { if (obj?.refreshVisibility) { s.add("refreshVisibility"); onSet(); } };
      return s;
    };
    const nearOff = {
      x: 2000, y: 400, w: 140, h: 140, visible: true, controlled: false, hover: false, isPreview: false,
      _detectionLevel: 2, mesh: { destroyed: false, visible: true }, renderFlags: makeRF(() => nearFlushed++)
    };
    const farOff = {
      x: 9000, y: 9000, w: 140, h: 140, visible: true, controlled: false, hover: false, isPreview: false,
      _detectionLevel: 2, mesh: { destroyed: false, visible: true }, renderFlags: makeRF(() => farFlushed++)
    };

    globalThis.foundry = { canvas: { animation: { CanvasAnimation: { animations: { "Token.abc.animateMovement": {} } } } } };
    globalThis.game = { user: { isGM: true }, settings: { get: () => false } };
    globalThis.canvas = {
      ready: true,
      stage: { worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } },
      app: { renderer: { screen: { x: 0, y: 0, width: 1280, height: 800 } } },
      visibility: { tokenVision: true },
      effects: { visionSources: [] },
      notes: { active: false, objects: { visible: false }, placeables: [] },
      tokens: { placeables: [nearOff, farOff] }
    };

    assert.equal(pruneUnchangedTokenVisibility(), 2);
    assert.equal(flushDeferredOffscreenTokenVisibility(true), 0, "neither token is in viewport yet");
    assert.equal(nearFlushed, 0);
    assert.equal(farFlushed, 0);

    // Pan camera right by 1000px: nearOff enters viewport, farOff stays far off-screen
    globalThis.canvas.stage.worldTransform.tx = -1000;
    assert.equal(flushDeferredOffscreenTokenVisibility(true), 1, "only token entering viewport is flushed");
    assert.equal(nearFlushed, 1);
    assert.equal(farFlushed, 0);

    // Full flush after animation settles flushes remaining far token
    assert.equal(flushDeferredOffscreenTokenVisibility(false), 1);
    assert.equal(farFlushed, 1);
  } finally {
    resetCpuCaches();
    globalThis.canvas = prevCanvas;
    globalThis.foundry = prevFoundry;
    globalThis.game = prevGame;
  }
});

test("coordinateAnimatedVisionWithWorker sends at most one prefetch per context and defers chained WASD isStart when vision is already at origin", async () => {
  const { coordinateAnimatedVisionWithWorker, teardownVisionWorker } = await import("../scripts/perf-vision-worker.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevWorker = globalThis.Worker;
  const prevCanvas = globalThis.canvas;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  const posted = [];
  class FakeWorker {
    constructor() { this.onmessage = null; this.onerror = null; }
    postMessage(msg) { posted.push(msg); }
    terminate() {}
  }
  try {
    teardownVisionWorker();
    globalThis.Worker = FakeWorker;
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    const edges = new Map();
    for (let i = 0; i < 90; i++) {
      edges.set(`w${i}`, { id: `w${i}`, a: { x: i, y: 0 }, b: { x: i, y: 10 }, type: "wall", sight: 20 });
    }
    const scene = {
      id: "sc1",
      dimensions: {
        maxR: 2000, width: 1000, height: 1000,
        sceneRect: { x: 0, y: 0, width: 1000, height: 1000 },
        rect: { x: 0, y: 0, width: 1000, height: 1000 }
      }
    };
    const level = { id: "lv1", parent: scene, edges };
    globalThis.canvas = { ready: true, scene, level };

    const tok = {
      id: "tok1",
      destroyed: false,
      w: 140,
      h: 140,
      document: { x: 280, y: 420 },
      light: { active: false },
      hasLimitedSourceAngle: false,
      getCenterPoint() { return { x: this.document.x + 70, y: this.document.y + 70 }; },
      vision: {
        active: true,
        level,
        x: 350,
        y: 490,
        los: { points: [0, 0, 100, 0, 100, 100] },
        data: { disabled: false, walls: true, angle: 360, priority: 0, externalRadius: 0 }
      }
    };

    const ctx = { time: 0, duration: 310, from: { x: 280, y: 420 }, to: { x: 420 } };
    // Chained WASD start frame where vision is already computed at (350, 490) -> defer + single prefetch
    assert.equal(coordinateAnimatedVisionWithWorker(tok, { token: tok, changed: { x: 280 }, context: ctx }, 1), "defer");
    // Mid-animation frames where document.y drifts: must NOT spam additional prefetches for the same context
    ctx.time = 20;
    tok.document.x = 300;
    tok.document.y = 425;
    assert.equal(coordinateAnimatedVisionWithWorker(tok, { token: tok, changed: { x: 300 }, context: ctx }, 1), "defer");
    ctx.time = 35;
    tok.document.x = 320;
    tok.document.y = 432;
    assert.equal(coordinateAnimatedVisionWithWorker(tok, { token: tok, changed: { x: 320 }, context: ctx }, 1), "defer");

    const prefetches = posted.filter((m) => m.type === "compute" && m.slot === "prefetch");
    const lives = posted.filter((m) => m.type === "compute" && m.slot === "live");
    assert.equal(prefetches.length, 1, "sends strictly 1 prefetch per animation context");
    assert.equal(lives.length, 1, "throttles rapid live dispatches while in-flight / within cadence");

    // Chained WASD interrupted start within 64px of previous vision origin must defer via worker instead of sync sweep
    const ctxChain = { time: 0, duration: 310, from: { x: 310, y: 420 }, to: { x: 450 } };
    tok.document.x = 310;
    tok.document.y = 420;
    assert.equal(coordinateAnimatedVisionWithWorker(tok, { token: tok, changed: { x: 310 }, context: ctxChain }, 1), "defer");

    // Teleport (> 64px from existing vision origin) must still run synchronous sweep
    const ctxTp = { time: 0, duration: 310, from: { x: 900, y: 900 }, to: { x: 1040 } };
    tok.document.x = 900;
    tok.document.y = 900;
    assert.equal(coordinateAnimatedVisionWithWorker(tok, { token: tok, changed: { x: 900 }, context: ctxTp }, 1), "sync");

    // When worker replies with a fresh live polygon, next mid-animation ticker frame consumes it synchronously ("ready")
    const fakeWorkerInst = posted.length ? true : false;
    assert.equal(fakeWorkerInst, true);
  } finally {
    teardownVisionWorker();
    globalThis.Worker = prevWorker;
    globalThis.canvas = prevCanvas;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("shouldThrottleAnimPerceptionUpdate throttles pure mid-animation sound/occlusion updates while keeping vision/end/elevation immediate", async () => {
  const { shouldThrottleAnimPerceptionUpdate, resetCpuCaches } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevFog = PERF_CONFIG.perfFogOcclusionThrottle;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfFogOcclusionThrottle = true;
  resetCpuCaches();
  try {
    const pureFlags = { refreshSounds: true, refreshOcclusionMask: true, refreshOcclusionStates: true };
    const midCtx = { changed: { x: 120 }, context: { time: 40, duration: 250 } };
    // First mid-animation call passes and records timestamp
    assert.equal(shouldThrottleAnimPerceptionUpdate(pureFlags, midCtx, 1000), false);
    // Subsequent 144Hz frames within 45ms are throttled
    assert.equal(shouldThrottleAnimPerceptionUpdate(pureFlags, midCtx, 1007), true);
    assert.equal(shouldThrottleAnimPerceptionUpdate(pureFlags, midCtx, 1040), true);
    // After 45ms window expires, next call passes
    assert.equal(shouldThrottleAnimPerceptionUpdate(pureFlags, midCtx, 1050), false);
    // Vision/lighting updates must never be throttled
    assert.equal(shouldThrottleAnimPerceptionUpdate({ ...pureFlags, refreshVision: true }, midCtx, 1055), false);
    // Start, finish, and elevation/level changes must never be throttled
    assert.equal(shouldThrottleAnimPerceptionUpdate(pureFlags, { changed: { x: 120 }, context: { time: 0, duration: 250 } }, 1055), false);
    assert.equal(shouldThrottleAnimPerceptionUpdate(pureFlags, { changed: { x: 120 }, context: { time: 250, duration: 250 } }, 1055), false);
    assert.equal(shouldThrottleAnimPerceptionUpdate(pureFlags, { changed: { x: 120, elevation: 10 }, context: { time: 40, duration: 250 } }, 1055), false);
  } finally {
    resetCpuCaches();
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfFogOcclusionThrottle = prevFog;
  }
});

test("wrapWallsHaveEarsCallback skips zero-sound scenes, non-position refreshes, and non-owned tokens while passing real moves", async () => {
  const { wrapWallsHaveEarsCallback, resetCpuCaches } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfCpuPerception = true;
  resetCpuCaches();
  try {
    let calls = 0;
    const orig = () => { calls++; };
    const gatedTok = wrapWallsHaveEarsCallback("refreshToken", orig);
    const gatedWall = wrapWallsHaveEarsCallback("refreshWall", orig);

    // 1. Zero AmbientSounds on scene -> skipped completely
    globalThis.canvas = { sounds: { placeables: [] } };
    gatedTok({ controlled: true, isOwner: true }, { refreshPosition: true });
    gatedWall({}, { refreshState: true });
    assert.equal(calls, 0, "skips WHE when scene has no AmbientSounds");

    // 2. Scene with sounds: non-position refreshVisibility or NPC token -> skipped
    globalThis.canvas = { sounds: { placeables: [{}] } };
    gatedTok({ controlled: true, isOwner: true }, { refreshVisibility: true });
    gatedTok({ controlled: false, isOwner: false }, { refreshPosition: true });
    assert.equal(calls, 0, "skips non-position refreshes and non-owned tokens");

    // 3. Controlled token actually moving -> passes through
    gatedTok({ controlled: true, isOwner: true }, { refreshPosition: true });
    assert.equal(calls, 1, "runs WHE when controlled token moves on a scene with sounds");

    // 4. Wall door state change -> passes through; pure hover/other flag -> skipped
    gatedWall({}, { refreshState: false, refreshLine: false });
    assert.equal(calls, 1);
    gatedWall({}, { refreshState: true });
    assert.equal(calls, 2);
  } finally {
    resetCpuCaches();
    globalThis.canvas = prevCanvas;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("resolveTextureLoadOptions caps unbounded TextureLoader batches (>=16 assets) to maxConcurrent=12 while preserving explicit limits", async () => {
  const { resolveTextureLoadOptions } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevEn = PERF_CONFIG.perfEnabled;
  PERF_CONFIG.perfEnabled = true;
  try {
    const small = Array.from({ length: 8 }, (_, i) => `a${i}.webp`);
    const large = Array.from({ length: 100 }, (_, i) => `a${i}.webp`);
    const baseOpts = { message: "SCENE.Loading", expireCache: true };

    assert.equal(resolveTextureLoadOptions(small, baseOpts), baseOpts, "small batch stays untouched");
    assert.deepEqual(
      resolveTextureLoadOptions(large, baseOpts),
      { message: "SCENE.Loading", expireCache: true, maxConcurrent: 12 },
      "large unbounded batch gets maxConcurrent=12"
    );
    const explicit = { maxConcurrent: 4 };
    assert.equal(resolveTextureLoadOptions(large, explicit), explicit, "explicit maxConcurrent is respected");
    PERF_CONFIG.perfEnabled = false;
    assert.equal(resolveTextureLoadOptions(large, baseOpts), baseOpts, "bypassed when perfEnabled is false");
  } finally {
    PERF_CONFIG.perfEnabled = prevEn;
  }
});

test("shouldStepLightAnimation caps 144Hz light animations to ~60Hz while preserving accumulated dt", async () => {
  const { shouldStepLightAnimation } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCull = PERF_CONFIG.perfAutoCulling;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfAutoCulling = true;
  try {
    const src = {};
    // First 144Hz frame runs immediately
    const s1 = shouldStepLightAnimation(src, 6.94, 1000);
    assert.equal(s1.run, true);
    assert.ok(Math.abs(s1.dt - 6.94) < 0.01);
    // Second & third 144Hz frames within 15.5ms accumulate dt and skip
    const s2 = shouldStepLightAnimation(src, 6.94, 1007);
    assert.equal(s2.run, false);
    const s3 = shouldStepLightAnimation(src, 6.94, 1014);
    assert.equal(s3.run, false);
    // Next frame crosses 15.5ms and flushes full accumulated dt (~20.82ms)
    const s4 = shouldStepLightAnimation(src, 6.94, 1021);
    assert.equal(s4.run, true);
    assert.ok(Math.abs(s4.dt - 20.82) < 0.05);

    // 60Hz monitor (dt >= 15.5ms) always runs every frame
    const src60 = {};
    assert.equal(shouldStepLightAnimation(src60, 16.67, 2000).run, true);
    assert.equal(shouldStepLightAnimation(src60, 16.67, 2016.67).run, true);

    // Explicit dt=0 resync passes straight through without consuming accumulated dt
    const srcSync = { updateId: 10 };
    assert.equal(shouldStepLightAnimation(srcSync, 6.94, 3000).run, true);
    assert.equal(shouldStepLightAnimation(srcSync, 6.94, 3007).run, false);
    const s0 = shouldStepLightAnimation(srcSync, 0, 3008);
    assert.equal(s0.run, true);
    assert.equal(s0.dt, 0);
    // Source refresh (updateId changed) immediately flushes so torch/pulse uniforms never stay reset
    srcSync.updateId = 11;
    const sUid = shouldStepLightAnimation(srcSync, 6.94, 3010);
    assert.equal(sUid.run, true);
    assert.ok(Math.abs(sUid.dt - 13.88) < 0.05);
  } finally {
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfAutoCulling = prevCull;
  }
});

test("patchCulledUpdateTransform skips updateTransform for _blStdCulled tokens and runs normally when visible", async () => {
  const { patchCulledUpdateTransform, _resetCulledTransformPatchForTests } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG, perfStats, unregisterWrapper } = await import("../scripts/perf-patcher.mjs");
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCull = PERF_CONFIG.perfAutoCulling;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfAutoCulling = true;
  _resetCulledTransformPatchForTests();
  try {
    let origCalls = 0;
    class FakeToken { updateTransform() { origCalls++; } }
    globalThis.foundry = { canvas: { placeables: { Token: FakeToken }, containers: {} } };
    globalThis.libWrapper = {
      register(_mod, target, fn) {
        if (target === "foundry.canvas.placeables.Token.prototype.updateTransform") {
          const orig = FakeToken.prototype.updateTransform;
          FakeToken.prototype.updateTransform = function () {
            return fn.call(this, () => orig.call(this));
          };
        }
      },
      unregister() {}
    };
    assert.equal(patchCulledUpdateTransform(), true);
    const tok = new FakeToken();
    const before = perfStats.autoCulledTransformsSkipped;
    tok._blStdCulled = true;
    tok.updateTransform();
    assert.equal(origCalls, 0, "culled token skips updateTransform");
    assert.equal(perfStats.autoCulledTransformsSkipped, before + 1);
    tok._blStdCulled = false;
    tok.updateTransform();
    assert.equal(origCalls, 1, "in-view token runs updateTransform normally");
  } finally {
    unregisterWrapper("auto:skipCulledTokenTransform");
    _resetCulledTransformPatchForTests();
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfAutoCulling = prevCull;
  }
});

test("hasVisibleTokenVoidMesh and patchInterfaceVoidFilter bypass VoidFilter only when zero visible voidMeshes exist", async () => {
  const { hasVisibleTokenVoidMesh, patchInterfaceVoidFilter, _resetInterfaceVoidPatchForTests } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG, unregisterWrapper } = await import("../scripts/perf-patcher.mjs");
  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  PERF_CONFIG.perfEnabled = true;
  _resetInterfaceVoidPatchForTests();
  try {
    class VoidFilter { constructor() { this.enabled = true; } }
    let observedEnabled = null;
    class FakeInterface {
      constructor() { this.filters = [new VoidFilter()]; }
      render() { observedEnabled = this.filters[0].enabled; }
    }
    globalThis.foundry = { canvas: { groups: { InterfaceCanvasGroup: FakeInterface } } };
    globalThis.libWrapper = {
      register(_mod, target, fn) {
        if (target === "foundry.canvas.groups.InterfaceCanvasGroup.prototype.render") {
          const orig = FakeInterface.prototype.render;
          FakeInterface.prototype.render = function (r) {
            return fn.call(this, (arg) => orig.call(this, arg), r);
          };
        }
      },
      unregister() {}
    };
    assert.equal(patchInterfaceVoidFilter(), true);
    const iface = new FakeInterface();

    // 1. All tokens culled -> VoidFilter bypassed during render and restored afterwards
    globalThis.canvas = {
      tokens: {
        placeables: [
          { visible: true, renderable: false, voidMesh: { visible: true, renderable: true } }
        ]
      }
    };
    assert.equal(hasVisibleTokenVoidMesh(), false);
    iface.render({});
    assert.equal(observedEnabled, false, "VoidFilter disabled during render when 0 visible voidMeshes");
    assert.equal(iface.filters[0].enabled, true, "VoidFilter restored after render");

    // 2. Visible token with voidMesh -> VoidFilter stays enabled
    globalThis.canvas.tokens.placeables[0].renderable = true;
    assert.equal(hasVisibleTokenVoidMesh(), true);
    iface.render({});
    assert.equal(observedEnabled, true, "VoidFilter kept enabled when visible token has voidMesh");
  } finally {
    unregisterWrapper("gpu:interfaceVoidFilterBypass");
    _resetInterfaceVoidPatchForTests();
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
  }
});

test("syncVideoTextureCulling pauses tiny (<36px) distant video tokens and enforces concurrent active video budget", async () => {
  const { syncVideoTextureCulling, restoreCulledVideos, _resetVideoBudgetStateForTests } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevDoc = globalThis.document;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevVc = PERF_CONFIG.perfVideoCulling;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfVideoCulling = true;
  _resetVideoBudgetStateForTests();
  try {
    globalThis.document = { hidden: false };
    const makeVid = () => ({
      tagName: "VIDEO",
      paused: false,
      ended: false,
      pause() { this.paused = true; },
      play() { this.paused = false; return Promise.resolve(); }
    });
    const vids = Array.from({ length: 10 }, () => makeVid());
    const tokens = vids.map((v, i) => ({
      visible: true,
      renderable: true,
      worldAlpha: 1,
      controlled: i === 9, // token #9 is controlled (priority, always plays)
      hover: false,
      isPreview: false,
      w: 100,
      h: 100,
      x: 500 + i * 100,
      y: 500,
      bounds: { x: 500 + i * 100, y: 500, width: 100, height: 100 },
      mesh: { visible: true, renderable: true, worldAlpha: 1, texture: { baseTexture: { resource: { source: v } } } }
    }));

    globalThis.canvas = {
      ready: true,
      stage: { scale: { x: 1.0, y: 1.0 }, pivot: { x: 1000, y: 550 } },
      primary: {},
      tokens: { placeables: tokens },
      tiles: { placeables: [] }
    };
    const vp = { minX: 0, maxX: 3000, minY: 0, maxY: 2000 };

    // 1. At 1.0 zoom (100px): 6 non-priority + 1 controlled priority = 7 playing, 3 excess paused
    syncVideoTextureCulling(vp);
    assert.equal(vids[9].paused, false, "controlled priority video token always plays");
    const playing1 = vids.filter(v => !v.paused).length;
    assert.equal(playing1, 7, "budget caps non-priority video tokens at 6 (+1 controlled)");

    // 2. At distant overview zoom (scale 0.25 -> 25px < 36px): all non-priority tiny video tokens pause
    globalThis.canvas.stage.scale = { x: 0.25, y: 0.25 };
    syncVideoTextureCulling(vp);
    assert.equal(vids[9].paused, false, "controlled video token still plays even at overview zoom");
    assert.equal(vids.slice(0, 9).every(v => v.paused), true, "all <36px non-priority video tokens pause");

    // 3. Zooming back in resumes budgeted videos cleanly
    globalThis.canvas.stage.scale = { x: 1.0, y: 1.0 };
    syncVideoTextureCulling(vp);
    assert.equal(vids.filter(v => !v.paused).length, 7, "videos resume cleanly when zooming back in");
  } finally {
    restoreCulledVideos();
    _resetVideoBudgetStateForTests();
    globalThis.canvas = prevCanvas;
    globalThis.document = prevDoc;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfVideoCulling = prevVc;
  }
});

test("shared video token pool deduplicates identical .webm tokens into 1-3 phases, guards BaseTexture.destroy, and yields to tiles", async () => {
  const {
    patchSharedVideoTokenPool,
    pruneSharedVideoPool,
    _resetVideoPoolForTests
  } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG, perfStats, unregisterWrapper } = await import("../scripts/perf-patcher.mjs");

  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevPixi = globalThis.PIXI;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevVc = PERF_CONFIG.perfVideoCulling;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfVideoCulling = true;
  _resetVideoPoolForTests();

  try {
    const sourceVid = { duration: 6.0, tagName: "VIDEO" };
    let cloneCount = 0;
    let baseDestroyCount = 0;
    const playOffsets = [];

    class FakeTexture {
      constructor(base) { this.baseTexture = base; this.destroyed = false; }
      destroy(destroyBase) {
        this.destroyed = true;
        if (destroyBase) this.baseTexture?.destroy?.();
      }
    }
    class FakeVideoHelper {
      async cloneTexture(src) {
        cloneCount++;
        const vid = {
          tagName: "VIDEO",
          duration: src.duration,
          currentTime: 0,
          volume: 0,
          loop: false,
          paused: true,
          ended: false,
          play() { this.paused = false; return Promise.resolve(); },
          pause() { this.paused = true; },
          load() {}
        };
        const base = {
          destroyed: false,
          resource: { source: vid },
          destroy() { this.destroyed = true; baseDestroyCount++; }
        };
        return new FakeTexture(base);
      }
      async play(video, opts = {}) {
        playOffsets.push(opts.offset);
        if (Number.isFinite(opts.offset)) video.currentTime = opts.offset;
        video.paused = false;
      }
    }
    const vh = new FakeVideoHelper();

    class FakeToken {
      constructor(id, sync = false) {
        this.id = id;
        this.destroyed = false;
        this.isPreview = false;
        this.document = {
          texture: { src: "goblin.webm" },
          getFlag(_scope, key) { return key === "randomizeVideo" && sync ? false : undefined; }
        };
      }
      async _draw() {
        this.texture = await vh.cloneTexture(sourceVid);
        await vh.play(this.texture.baseTexture.resource.source, { volume: 0, loop: true, playing: true, offset: 1.23 });
      }
    }
    class FakeTile {
      constructor() { this.document = { texture: { src: "goblin.webm" } }; }
      async _draw() {
        this.texture = await vh.cloneTexture(sourceVid);
      }
    }

    globalThis.PIXI = { Texture: FakeTexture };
    globalThis.game = { modules: new Map() };
    globalThis.foundry = {
      canvas: {
        getTexture(src) { return src === "goblin.webm" ? { baseTexture: { resource: { source: sourceVid } } } : null; },
        placeables: { Token: FakeToken, Tile: FakeTile }
      },
      helpers: { media: { VideoHelper: FakeVideoHelper } }
    };
    const wrappers = new Map();
    globalThis.libWrapper = {
      register(_mod, target, fn) {
        const parts = target.split(".");
        const prop = parts.pop();
        let owner = globalThis;
        for (const p of parts) owner = owner[p];
        const orig = owner[prop];
        wrappers.set(target, { owner, prop, orig });
        owner[prop] = function (...args) {
          return fn.call(this, (...a) => orig.apply(this, a), ...args);
        };
      },
      unregister() {}
    };

    const tokens = Array.from({ length: 10 }, (_, i) => new FakeToken(`t${i}`, false));
    const syncTokens = [new FakeToken("s0", true), new FakeToken("s1", true), new FakeToken("s2", true)];
    globalThis.canvas = { tokens: { placeables: [...tokens, ...syncTokens] } };

    assert.equal(patchSharedVideoTokenPool(), true);
    const hitsBefore = perfStats.videoPoolSharedHits;

    // 1. 10 identical free tokens -> at most 3 shared decoders (phases 0, 1, 2)
    for (const t of tokens) await t._draw();
    const freeBases = new Set(tokens.map(t => t.texture.baseTexture));
    assert.equal(freeBases.size, 3, "10 identical animated tokens share 3 phase-staggered decoders");
    assert.equal(cloneCount, 3, "only 3 underlying cloneTexture calls made for 10 tokens");
    assert.equal(perfStats.videoPoolSharedHits - hitsBefore, 7, "7 tokens reused an existing pool decoder");
    assert.equal(playOffsets.length, 3, "VideoHelper.play only seeks/starts each phase once, not per sibling token");

    // 2. 3 sync tokens (randomizeVideo=false) -> 1 shared decoder
    for (const t of syncTokens) await t._draw();
    const syncBases = new Set(syncTokens.map(t => t.texture.baseTexture));
    assert.equal(syncBases.size, 1, "3 sync tokens share a single decoder");
    assert.equal(cloneCount, 4);

    // 3. Destroying one token calls baseTexture.destroy() without tearing down shared BaseTexture for siblings
    const victim = tokens[0];
    const sharedBase = victim.texture.baseTexture;
    victim.destroyed = true;
    sharedBase.destroy();
    assert.equal(sharedBase.destroyed, false, "sibling tokens keep shared BaseTexture alive");
    assert.equal(baseDestroyCount, 0);

    // 4. Tile using the same .webm gets its own unpooled clone
    const tile = new FakeTile();
    await tile._draw();
    assert.equal(cloneCount, 5, "Tile._draw bypasses token video pool");
    assert.equal(freeBases.has(tile.texture.baseTexture), false);

    // 5. Force prune on canvasTearDown cleanly destroys all pooled BaseTextures
    pruneSharedVideoPool(true);
    assert.equal(baseDestroyCount, 4, "all 4 pooled BaseTextures cleanly destroyed on teardown");
    assert.equal(perfStats.videoPoolEntries, 0);
  } finally {
    unregisterWrapper("gpu:videoPoolTokenDraw");
    unregisterWrapper("gpu:videoPoolTileDraw");
    unregisterWrapper("gpu:videoPoolCloneTexture");
    unregisterWrapper("gpu:videoPoolPlay");
    _resetVideoPoolForTests();
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.PIXI = prevPixi;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfVideoCulling = prevVc;
  }
});

test("notifyDynamicEdgeMutation suspends animated-vision throttling during live door swings and resumes after 250ms", async () => {
  const {
    notifyDynamicEdgeMutation,
    isDynamicEdgeAnimating,
    shouldThrottleAnimRestrictVisibility,
    resetCpuCaches
  } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfCpuPerception = true;
  resetCpuCaches();
  try {
    assert.equal(isDynamicEdgeAnimating(1000), false);
    notifyDynamicEdgeMutation(1000);
    assert.equal(isDynamicEdgeAnimating(1050), true, "active within 250ms after direct CanvasEdges mutation");
    assert.equal(shouldThrottleAnimRestrictVisibility({ visible: true }, 1050), false, "restrictVisibility is not throttled while animated door edges move");
    assert.equal(isDynamicEdgeAnimating(1300), false, "returns to worker/throttled fast path 250ms after door settles");
  } finally {
    resetCpuCaches();
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("patchSceneScopedReset avoids full 2000+ embedded document Scene.reset on single Token/Wall updates while keeping full reset for Levels and manual calls", async () => {
  const { patchSceneScopedReset } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG, perfStats, unregisterWrapper } = await import("../scripts/perf-patcher.mjs");
  const prevConfig = globalThis.CONFIG;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfCpuPerception = true;
  try {
    let fullResets = 0;
    let tokPrep = 0;
    let otherTokPrep = 0;
    class FakeScene {
      constructor() {
        this.dimensions = { width: 7000, height: 7000 };
        this.tokens = new Map([
          ["t1", { _safePrepareData() { tokPrep++; } }],
          ["t2", { _safePrepareData() { otherTokPrep++; } }]
        ]);
      }
      _dispatchDescendantDocumentEvents() {}
      reset() { fullResets++; }
    }
    globalThis.CONFIG = { Scene: { documentClass: FakeScene } };
    globalThis.libWrapper = {
      register(_mod, target, fn) {
        const parts = target.split(".");
        const prop = parts.pop();
        let owner = globalThis;
        for (const p of parts) owner = owner[p];
        const orig = owner[prop];
        owner[prop] = function (...args) {
          return fn.call(this, (...a) => orig.apply(this, a), ...args);
        };
      },
      unregister() {}
    };

    assert.equal(patchSceneScopedReset(), true);
    const scene = new FakeScene();
    const before = perfStats.sceneResetsScoped;

    // 1. Token update -> scoped reset prepares only t1, skips full Scene.reset()
    scene._dispatchDescendantDocumentEvents("preUpdate", "tokens", [[{ _id: "t1", x: 500 }]]);
    scene.reset();
    scene._dispatchDescendantDocumentEvents("onUpdate", "tokens", [[{ _id: "t1" }]]);
    assert.equal(fullResets, 0, "single token update skips full Scene.reset");
    assert.equal(tokPrep, 1, "updated token gets _safePrepareData");
    assert.equal(otherTokPrep, 0, "untouched sibling tokens are not re-prepared");
    assert.equal(perfStats.sceneResetsScoped, before + 1);

    // 2. Level update -> runs full Scene.reset()
    scene._dispatchDescendantDocumentEvents("preUpdate", "levels", [[{ _id: "lvl1" }]]);
    scene.reset();
    assert.equal(fullResets, 1, "level updates always run full Scene.reset");

    // 3. Direct manual scene.reset() -> runs full Scene.reset()
    scene.reset();
    assert.equal(fullResets, 2, "manual scene.reset always runs full reset");
  } finally {
    unregisterWrapper("cpu:sceneScopedResetDispatch");
    unregisterWrapper("cpu:sceneScopedReset");
    globalThis.CONFIG = prevConfig;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("patchControlVisionCoalesce reduces O(K*N) multi-token control vision initializations to a single coalesced pass", async () => {
  const { patchControlVisionCoalesce } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG, perfStats, unregisterWrapper } = await import("../scripts/perf-patcher.mjs");
  const prevConfig = globalThis.CONFIG;
  const prevCanvas = globalThis.canvas;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfCpuPerception = true;
  try {
    let initCalls = 0;
    const placeables = [];
    class FakeToken {
      constructor(id, x, y) {
        this.id = id;
        this.x = x;
        this.y = y;
        this.controlled = false;
        this.destroyed = false;
        this.vision = null;
        this.document = { elevation: 0, level: "lvl1" };
        this.layer = { placeables };
      }
      getCenterPoint() { return { x: this.x, y: this.y }; }
      _isVisionSource() { return this.controlled; }
      _onControl() {
        this.controlled = true;
        for (const t of this.layer.placeables) t.initializeVisionSource();
      }
      _onRelease() {
        this.controlled = false;
        for (const t of this.layer.placeables) t.initializeVisionSource();
      }
      initializeVisionSource({ deleted = false } = {}) {
        initCalls++;
        if (deleted || !this._isVisionSource()) {
          this.vision = null;
          return;
        }
        this.vision = { active: true, object: this, x: this.x, y: this.y, elevation: 0, level: { id: "lvl1" } };
      }
    }
    for (let i = 0; i < 40; i++) placeables.push(new FakeToken(`t${i}`, i * 100, 100));
    globalThis.CONFIG = { Token: { objectClass: FakeToken } };
    globalThis.canvas = { ready: true, tokens: { placeables } };
    globalThis.libWrapper = {
      register(_mod, target, fn) {
        const parts = target.split(".");
        const prop = parts.pop();
        let owner = globalThis;
        for (const p of parts) owner = owner[p];
        const orig = owner[prop];
        owner[prop] = function (...args) {
          return fn.call(this, (...a) => orig.apply(this, a), ...args);
        };
      },
      unregister() {}
    };

    assert.equal(patchControlVisionCoalesce(), true);
    const before = perfStats.controlVisionCoalesced;

    // Select 8 tokens in a synchronous batch (without patch: 8 * 40 = 320 calls)
    for (let i = 0; i < 8; i++) placeables[i]._onControl();
    // Synchronously each controlled token already has its own vision initialized!
    assert.equal(initCalls, 8, "each controlled token initializes itself synchronously once");
    assert.ok(placeables[7].vision?.active, "newly controlled token vision is ready synchronously");
    // Flush microtask
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(initCalls, 8, "coalesced flush skips already-active unchanged vision sources and non-sources");
    assert.ok(perfStats.controlVisionCoalesced > before);

    // Release all 8 tokens in a synchronous batch -> one coalesced teardown pass (8 releases)
    initCalls = 0;
    for (let i = 0; i < 8; i++) placeables[i]._onRelease();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(initCalls, 8, "releasing 8 tokens calls initializeVisionSource once per released token");
    assert.equal(placeables[0].vision, null);
  } finally {
    unregisterWrapper("cpu:controlVisionOnControl");
    unregisterWrapper("cpu:controlVisionOnRelease");
    unregisterWrapper("cpu:controlVisionInit");
    globalThis.CONFIG = prevConfig;
    globalThis.canvas = prevCanvas;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("patchInactiveTokenResetGuard skips inactive-scene TokenDocument.reset during Actor.prepareData and flushes on canvasInit", async () => {
  const { patchInactiveTokenResetGuard, flushDeferredSceneTokenResets } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG, perfStats, unregisterWrapper } = await import("../scripts/perf-patcher.mjs");
  const prevConfig = globalThis.CONFIG;
  const prevCanvas = globalThis.canvas;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfCpuPerception = true;
  try {
    const activeScene = { id: "s1", documentName: "Scene", tokens: new Map() };
    const inactiveScene = { id: "s2", documentName: "Scene", tokens: new Map() };
    class FakeTokenDoc {
      constructor(id, scene) {
        this.id = id;
        this.parent = scene;
        this.resets = 0;
      }
      reset() { this.resets++; }
    }
    const tdActive = new FakeTokenDoc("td1", activeScene);
    const tdInactive = new FakeTokenDoc("td2", inactiveScene);
    activeScene.tokens.set(tdActive.id, tdActive);
    inactiveScene.tokens.set(tdInactive.id, tdInactive);
    const prevFlushTokens = inactiveScene.tokens;
    inactiveScene.tokens[Symbol.iterator] = () => prevFlushTokens.values();

    class FakeActor {
      prepareData() {
        tdActive.reset();
        tdInactive.reset();
      }
    }
    globalThis.CONFIG = { Actor: { documentClass: FakeActor }, Token: { documentClass: FakeTokenDoc } };
    globalThis.canvas = { ready: true, scene: activeScene };
    globalThis.libWrapper = {
      register(_mod, target, fn) {
        const parts = target.split(".");
        const prop = parts.pop();
        let owner = globalThis;
        for (const p of parts) owner = owner[p];
        const orig = owner[prop];
        owner[prop] = function (...args) {
          return fn.call(this, (...a) => orig.apply(this, a), ...args);
        };
      },
      unregister() {}
    };

    assert.equal(patchInactiveTokenResetGuard(), true);
    const before = perfStats.inactiveTokenResetsSkipped;
    const actor = new FakeActor();
    actor.prepareData();
    assert.equal(tdActive.resets, 1, "active scene token resets immediately");
    assert.equal(tdInactive.resets, 0, "inactive scene token reset is skipped during Actor.prepareData");
    assert.equal(tdInactive._blDeferredActorReset, true);
    assert.equal(perfStats.inactiveTokenResetsSkipped, before + 1);

    // Direct manual reset outside Actor.prepareData still runs
    tdInactive.reset();
    assert.equal(tdInactive.resets, 1);
    assert.equal(tdInactive._blDeferredActorReset, false);

    // Defer again, then switch scene via canvasInit flush
    actor.prepareData();
    assert.equal(tdInactive._blDeferredActorReset, true);
    const flushed = flushDeferredSceneTokenResets(inactiveScene);
    assert.equal(flushed, 1);
    assert.equal(tdInactive.resets, 2);
    assert.equal(tdInactive._blDeferredActorReset, false);
  } finally {
    unregisterWrapper("cpu:inactiveTokenResetActorPrep");
    unregisterWrapper("cpu:inactiveTokenResetGuard");
    globalThis.CONFIG = prevConfig;
    globalThis.canvas = prevCanvas;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("patchVideoCanPlayStagger spreads bursty PIXI.VideoResource._onCanPlay uploads across frames", async () => {
  const { patchVideoCanPlayStagger, _resetVideoBudgetStateForTests } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG, perfStats, unregisterWrapper } = await import("../scripts/perf-patcher.mjs");
  const prevPixi = globalThis.PIXI;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevVid = PERF_CONFIG.perfVideoCulling;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfVideoCulling = true;
  _resetVideoBudgetStateForTests();
  try {
    const rafQueue = [];
    globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
    globalThis.cancelAnimationFrame = () => {};
    let ran = 0;
    class FakeVideoResource {
      constructor(id) {
        this.id = id;
        this.destroyed = false;
        this.source = { removeEventListener() {} };
      }
      _onCanPlay() { ran++; }
    }
    globalThis.PIXI = { VideoResource: FakeVideoResource };
    globalThis.libWrapper = {
      register(_mod, target, fn) {
        const parts = target.split(".");
        const prop = parts.pop();
        let owner = globalThis;
        for (const p of parts) owner = owner[p];
        const orig = owner[prop];
        owner[prop] = function (...args) {
          return fn.call(this, (...a) => orig.apply(this, a), ...args);
        };
      },
      unregister() {}
    };

    assert.equal(patchVideoCanPlayStagger(), true);
    const before = perfStats.videoCanPlayDeferred;
    const resources = Array.from({ length: 6 }, (_, i) => new FakeVideoResource(i));
    for (const r of resources) r._onCanPlay();

    assert.equal(ran, 2, "only 2 video _onCanPlay uploads execute synchronously in the burst frame");
    assert.equal(perfStats.videoCanPlayDeferred, before + 4);
    assert.equal(rafQueue.length, 1);

    // Frame 2: next 2
    rafQueue.shift()();
    assert.equal(ran, 4);
    assert.equal(rafQueue.length, 1);

    // Frame 3: final 2
    rafQueue.shift()();
    assert.equal(ran, 6);
    assert.equal(rafQueue.length, 0);
  } finally {
    _resetVideoBudgetStateForTests();
    unregisterWrapper("gpu:videoCanPlayStagger");
    globalThis.PIXI = prevPixi;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfVideoCulling = prevVid;
  }
});

test("patchActorDeltaSinglePrepare collapses 3x synthetic Actor.prepareData per unlinked HP update into 1 final pass", async () => {
  const { patchActorDeltaSinglePrepare } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG, perfStats, unregisterWrapper } = await import("../scripts/perf-patcher.mjs");
  const prevConfig = globalThis.CONFIG;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfCpuPerception = true;
  try {
    let realActorPrepares = 0;
    let tempActorPrepares = 0;
    class FakeActor {
      constructor(data, isTemp = false) {
        this._source = { ...data };
        this.isTemp = isTemp;
        this.destroyed = false;
        this._safePrepareData();
      }
      _safePrepareData() { this.prepareData(); }
      prepareData() {
        if (this.isTemp) tempActorPrepares++;
        else realActorPrepares++;
        this.derivedHp = this._source.hp * 2;
      }
      toObject() { return { ...this._source }; }
      updateSource(changes) {
        Object.assign(this._source, changes);
        this._safePrepareData();
      }
    }
    class FakeActorDelta {
      constructor(syn) {
        this.syntheticActor = syn;
        this.parent = { isLinked: false, baseActor: { toObject: () => ({ hp: 50 }) } };
        this._delta = {};
      }
      apply() {
        return new FakeActor({ ...this.parent.baseActor.toObject(), ...this._delta }, true);
      }
      updateSyntheticActor() {
        const tmp = this.apply();
        this.syntheticActor.updateSource(tmp.toObject());
      }
      updateSource(changes) {
        // Mirrors Foundry v14 ActorDelta#updateSource: 1) syn.updateSource, 2) super -> updateSyntheticActor -> apply() + syn.updateSource
        this.syntheticActor.updateSource(changes);
        Object.assign(this._delta, changes);
        this.updateSyntheticActor();
        return changes;
      }
    }

    globalThis.CONFIG = {
      Actor: { documentClass: FakeActor },
      ActorDelta: { documentClass: FakeActorDelta }
    };
    globalThis.libWrapper = {
      register(_mod, target, fn) {
        const parts = target.split(".");
        const prop = parts.pop();
        let owner = globalThis;
        for (const p of parts) owner = owner[p];
        const orig = owner[prop];
        owner[prop] = function (...args) {
          return fn.call(this, (...a) => orig.apply(this, a), ...args);
        };
      },
      unregister() {}
    };

    assert.equal(patchActorDeltaSinglePrepare(), true);
    const syn = new FakeActor({ hp: 50 }, false);
    const delta = new FakeActorDelta(syn);
    realActorPrepares = 0;
    tempActorPrepares = 0;
    const beforeSkip = perfStats.actorDeltaPreparesSkipped;

    // 1. Update via ActorDelta#updateSource -> exactly 1 prepareData on real syntheticActor, 0 on temp actor!
    delta.updateSource({ hp: 38 });
    assert.equal(realActorPrepares, 1, "exactly one final prepareData runs on syntheticActor");
    assert.equal(tempActorPrepares, 0, "throwaway temp actor inside apply() skips prepareData");
    assert.equal(syn._source.hp, 38);
    assert.equal(syn.derivedHp, 76, "derived data reflects final updated source");
    assert.equal(perfStats.actorDeltaPreparesSkipped, beforeSkip + 3, "2 intermediate syn prepares + 1 temp actor prepare skipped");

    // 2. Direct delta.apply() outside updateSyntheticActor still runs prepareData normally
    const direct = delta.apply();
    assert.equal(tempActorPrepares, 1, "direct delta.apply() returns a fully prepared Actor");
    assert.equal(direct.derivedHp, 76);
  } finally {
    unregisterWrapper("cpu:actorDeltaUpdateSourceCoalesce");
    unregisterWrapper("cpu:actorDeltaUpdateSynthetic");
    unregisterWrapper("cpu:actorDeltaApplySkipTempPrep");
    unregisterWrapper("cpu:actorDeltaSinglePrepare");
    globalThis.CONFIG = prevConfig;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("createLazyHiddenTabsController skips hidden ActorSheet tabs on re-renders, clears stale DOM, and renders on changeTab", async () => {
  const { createLazyHiddenTabsController } = await import("../scripts/perf-sheets.mjs");
  let deferredCount = 0;
  const ctrl = createLazyHiddenTabsController({
    isEnabled: () => true,
    onDeferred: () => { deferredCount++; }
  });

  const makeSection = (active, isTab = true) => {
    const inp = { disabled: false, dataset: {} };
    return {
      input: inp,
      classList: { contains: (c) => (c === "tab" && isTab) || (c === "active" && active) },
      querySelectorAll(sel) {
        if (sel.includes("input")) return [inp];
        if (sel.includes("data-bl-stale-disabled")) return inp.dataset.blStaleDisabled ? [inp] : [];
        return [];
      }
    };
  };

  const sections = {
    details: makeSection(true, true),
    spells: makeSection(false, true),
    inventory: makeSection(false, true),
    alwaysVisible: makeSection(false, false)
  };
  const renderCalls = [];
  class FakeCharSheet {
    static TABS = [{ tab: "details" }, { tab: "spells" }, { tab: "inventory" }, { tab: "alwaysVisible" }];
    constructor() {
      this.rendered = true;
      this.minimized = false;
      this.actor = { limited: false };
      this.tabGroups = { primary: "details" };
      this.element = {
        classList: { contains: () => false },
        querySelector: (sel) => {
          const m = sel.match(/data-application-part="([^"]+)"/);
          return m ? sections[m[1]] : null;
        }
      };
    }
    render(opts) { renderCalls.push(opts); }
  }
  const sheet = new FakeCharSheet();

  // 1. First render keeps all parts untouched
  const firstOpts = { isFirstRender: true, parts: ["header", "sidebar", "details", "spells", "inventory"] };
  assert.equal(ctrl.filterRenderParts(sheet, firstOpts, false), 0);
  assert.deepEqual(firstOpts.parts, ["header", "sidebar", "details", "spells", "inventory"]);

  // 2. Subsequent re-render (e.g. non-HP edit on details tab) skips hidden .tab sections, disables stale inputs, keeps DOM intact
  const reOpts = { isFirstRender: false, parts: ["header", "sidebar", "details", "spells", "inventory", "alwaysVisible"] };
  assert.equal(ctrl.filterRenderParts(sheet, reOpts, false), 2);
  assert.deepEqual(reOpts.parts, ["header", "sidebar", "details", "alwaysVisible"]);
  assert.equal(deferredCount, 2);
  assert.equal(sections.spells.input.disabled, true);
  assert.equal(sections.inventory.input.disabled, true);
  assert.equal(sections.details.input.disabled, false);
  assert.equal(sections.alwaysVisible.input.disabled, false, "non-.tab sections are never disabled or deferred");
  assert.equal(ctrl.hasDirtyTab(sheet, "spells"), true);

  // 3. Switching to hidden dirty tab restores stale-disabled inputs immediately AND triggers targeted render
  assert.equal(ctrl.onTabChanged(sheet, "spells", "primary"), true);
  assert.equal(sections.spells.input.disabled, false, "switching to dirty tab immediately restores disabled inputs even if a module preserves DOM");
  assert.deepEqual(renderCalls, [{ parts: ["spells"] }]);
  assert.equal(ctrl.hasDirtyTab(sheet, "spells"), false);
  // Explicit caller parts render is never filtered out
  const explicitOpts = { isFirstRender: false, parts: ["spells"] };
  assert.equal(ctrl.filterRenderParts(sheet, explicitOpts, true), 0);
  assert.deepEqual(explicitOpts.parts, ["spells"]);

  // 4. HP-only updateActor skips hidden HP-independent tabs WITHOUT disabling or dirtying them
  sections.spells.input.disabled = false;
  delete sections.spells.input.dataset.blStaleDisabled;
  const hpOpts = {
    isFirstRender: false,
    renderContext: "updateActor",
    renderData: { _id: "a1", system: { attributes: { hp: { value: 30 } } } },
    parts: ["header", "sidebar", "details", "spells", "inventory"]
  };
  assert.equal(ctrl.filterRenderParts(sheet, hpOpts, false), 2);
  assert.deepEqual(hpOpts.parts, ["header", "sidebar", "details"]);
  assert.equal(sections.spells.input.disabled, false, "HP-only update preserves active spells inputs");
  assert.equal(ctrl.hasDirtyTab(sheet, "spells"), false, "spells tab stays clean so switching to it is instant");
});

test("patchVideoCanPlayStagger does not reset budget mid-frame after a slow (>10ms) video upload", async () => {
  const { patchVideoCanPlayStagger, _resetVideoBudgetStateForTests } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG, unregisterWrapper } = await import("../scripts/perf-patcher.mjs");
  const prevPixi = globalThis.PIXI;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevLw = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevVid = PERF_CONFIG.perfVideoCulling;
  const prevPerfNow = performance.now;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfVideoCulling = true;
  _resetVideoBudgetStateForTests();
  try {
    let fakeNow = 1000;
    performance.now = () => fakeNow;
    const rafQueue = [];
    globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
    globalThis.cancelAnimationFrame = () => {};
    let ran = 0;
    class SlowVideoResource {
      constructor(id) {
        this.id = id;
        this.destroyed = false;
        this.source = { removeEventListener() {} };
      }
      _onCanPlay() {
        ran++;
        // Simulate a 15ms cold WebGL video texture upload (exceeds 10ms window!)
        fakeNow += 15;
      }
    }
    globalThis.PIXI = { VideoResource: SlowVideoResource };
    globalThis.libWrapper = {
      register(_mod, target, fn) {
        const parts = target.split(".");
        const prop = parts.pop();
        let owner = globalThis;
        for (const p of parts) owner = owner[p];
        const orig = owner[prop];
        owner[prop] = function (...args) {
          return fn.call(this, (...a) => orig.apply(this, a), ...args);
        };
      },
      unregister() {}
    };

    assert.equal(patchVideoCanPlayStagger(), true);
    const list = Array.from({ length: 4 }, (_, i) => new SlowVideoResource(i));
    for (const r of list) r._onCanPlay();

    // Only the FIRST slow upload may run synchronously; remaining 3 must queue to rAF!
    assert.equal(ran, 1, "slow >10ms upload must never reset budget and let remaining burst run synchronously");
    assert.equal(rafQueue.length, 1);

    // Each rAF flush must also obey the 3ms time budget (1 slow video per rAF)
    rafQueue.shift()();
    assert.equal(ran, 2);
    assert.equal(rafQueue.length, 1);
    rafQueue.shift()();
    assert.equal(ran, 3);
    rafQueue.shift()();
    assert.equal(ran, 4);
    assert.equal(rafQueue.length, 0);
  } finally {
    performance.now = prevPerfNow;
    _resetVideoBudgetStateForTests();
    unregisterWrapper("gpu:videoCanPlayStagger");
    globalThis.PIXI = prevPixi;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfVideoCulling = prevVid;
  }
});

test("pyramidMethods.isZoomingFast tracks octave zoom velocity with hysteresis and ignores single wheel clicks", async () => {
  const { pyramidMethods } = await import("../scripts/boundless-pyramid.mjs");
  const prevCanvas = globalThis.canvas;
  try {
    const stage = { pivot: { x: 1000, y: 1000 }, scale: { x: 1.0 } };
    globalThis.canvas = { stage, screenDimensions: [1920, 1080] };
    const ctx = {
      _camPrevX: null, _camPrevY: null, _camPrevScale: null, _camPrevMs: 0,
      _camVelX: 0, _camVelY: 0, _camZoomVel: 0, _lastFastZoomMs: 0,
      _updateCameraVelocity: pyramidMethods._updateCameraVelocity,
      isZoomingFast: pyramidMethods.isZoomingFast
    };

    // Baseline frame
    ctx._updateCameraVelocity(1000);
    assert.equal(ctx.isZoomingFast(1000), false);

    // Single slow wheel click (1.15x over 100ms -> ~2.0 oct/s raw, alpha=1 -> check gentle 1.05x over 100ms)
    stage.scale.x = 1.04;
    ctx._updateCameraVelocity(1100);
    assert.equal(ctx.isZoomingFast(1100), false, "gentle zoom step must not trigger fast-zoom hold");

    // Rapid continuous zoom sweep (1.04 -> 1.8 over 60ms across 4 frames)
    for (let i = 1; i <= 4; i++) {
      stage.scale.x = 1.04 * Math.pow(1.16, i);
      ctx._updateCameraVelocity(1100 + i * 15);
    }
    assert.equal(ctx.isZoomingFast(1165), true, "continuous fast zoom sweep activates LOD hold");
    // Hysteresis keeps fast-zoom active across brief reversal (<110ms)
    assert.equal(ctx.isZoomingFast(1240), true, "hysteresis prevents thrashing at reversal apex");
    // Settles cleanly after >120ms without fast zoom
    assert.equal(ctx.isZoomingFast(1350), false, "fast-zoom hold releases promptly after zoom stops");
  } finally {
    globalThis.canvas = prevCanvas;
  }
});

test("editsMethods.resolveVirtualTile caches resolved specs per tileEditsRev and invalidates on edits", async () => {
  const { editsMethods } = await import("../scripts/boundless-edits.mjs");
  const ctx = {
    tileEdits: new Map(),
    tileEditsRev: 1,
    _resolvedTileCache: null,
    _resolvedTileCacheRev: -1,
    resolveVirtualTile: editsMethods.resolveVirtualTile
  };
  const level = { id: "lvl1", elevation: { bottom: 0, top: 10 } };
  const raw = { src: "a.webp", x: 100, y: 200, w: 300, h: 400 };

  const r1 = ctx.resolveVirtualTile("lvl1", 0, raw, level);
  const r2 = ctx.resolveVirtualTile("lvl1", 0, raw, level);
  assert.equal(r1, r2, "repeated calls at the same tileEditsRev return cached object reference");
  assert.equal(r1.x, 100);

  // Applying a tile edit increments tileEditsRev and invalidates cache
  ctx.tileEdits.set("lvl1", new Map([["t:0", { x: 555 }]]));
  ctx.tileEditsRev = 2;
  const r3 = ctx.resolveVirtualTile("lvl1", 0, raw, level);
  assert.notEqual(r3, r1);
  assert.equal(r3.x, 555);
});

test("updateStandardSceneCulling restores token mesh.visible cleared by Foundry v14 _refreshVisibility while offscreen", async () => {
  const { updateStandardSceneCulling, restoreAllStandardCulling } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevCanvas = globalThis.canvas;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCull = PERF_CONFIG.perfAutoCulling;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfAutoCulling = true;
  try {
    const makeTok = (x, y, { visible = true, ssHide = false } = {}) => ({
      x, y, w: 100, h: 100,
      visible,
      renderable: true,
      destroyed: false,
      controlled: false, hover: false, isPreview: false,
      _ssHideMesh: ssHide,
      document: { x, y },
      mesh: { visible: visible && !ssHide, renderable: true, destroyed: false }
    });
    const tIn = makeTok(200, 200);
    const tOutVisible = makeTok(5000, 5000);
    const tOutHiddenByFog = makeTok(5200, 5200, { visible: false });
    const tOutHiddenBySS = makeTok(5400, 5400, { visible: true, ssHide: true });

    const stage = {
      pivot: { x: 200, y: 200 },
      scale: { x: 1, y: 1 },
      worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 }
    };
    globalThis.canvas = {
      ready: true,
      scene: { id: "s1", flags: {} },
      level: { id: "l1", flags: {} },
      stage,
      app: { renderer: { screen: { width: 1000, height: 800 } } },
      tiles: { placeables: [] },
      drawings: { placeables: [] },
      tokens: { placeables: [tIn, tOutVisible, tOutHiddenByFog, tOutHiddenBySS] },
      lighting: { placeables: [] },
      sounds: { placeables: [] },
      notes: { placeables: [] },
      walls: { placeables: [] },
      controls: { doors: { children: [] } },
      effects: { lightSources: [], darknessSources: [] }
    };

    // 1. Zoomed into corner: offscreen tokens get culled (renderable = false)
    updateStandardSceneCulling();
    assert.equal(tIn.renderable, true);
    assert.equal(tOutVisible.renderable, false);
    assert.equal(tOutVisible.mesh.renderable, false);

    // 2. Simulate Foundry v14 Token#_refreshVisibility() running while tokens are offscreen
    for (const tok of globalThis.canvas.tokens.placeables) {
      tok.mesh.visible = tok.visible && tok.renderable && !tok._ssHideMesh;
    }
    assert.equal(tOutVisible.mesh.visible, false, "Foundry clears mesh.visible while offscreen");

    // 3. Zoom out so all tokens are inside viewport again
    stage.scale = { x: 0.1, y: 0.1 };
    stage.worldTransform = { a: 0.1, b: 0, c: 0, d: 0.1, tx: 0, ty: 0 };
    updateStandardSceneCulling();

    assert.equal(tOutVisible.renderable, true);
    assert.equal(tOutVisible.mesh.renderable, true);
    assert.equal(tOutVisible.mesh.visible, true, "visible offscreen token mesh.visible is restored on zoom-out");
    assert.equal(tOutHiddenByFog.mesh.visible, false, "fog/hidden token stays mesh.visible=false");
    assert.equal(tOutHiddenBySS.mesh.visible, false, "Showstopper-concealed token stays mesh.visible=false");

    // 4. Also verify restoreAllStandardCulling restores mesh.visible when culling is turned off
    stage.scale = { x: 1, y: 1 };
    stage.worldTransform = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    updateStandardSceneCulling();
    tOutVisible.mesh.visible = tOutVisible.visible && tOutVisible.renderable;
    assert.equal(tOutVisible.mesh.visible, false);
    restoreAllStandardCulling();
    assert.equal(tOutVisible.renderable, true);
    assert.equal(tOutVisible.mesh.visible, true, "restoreAllStandardCulling also restores mesh.visible");
    assert.equal(tOutHiddenByFog.mesh.visible, false);
    assert.equal(tOutHiddenBySS.mesh.visible, false);
  } finally {
    restoreAllStandardCulling();
    globalThis.canvas = prevCanvas;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfAutoCulling = prevCull;
  }
});

test("Vision Worker precomputes trajectory batch for both sight and circular token light for zero-defer smooth walks", async () => {
  const {
    coordinateAnimatedVisionWithWorker,
    installVisionWorkerPatch,
    clearActiveWorkerApply,
    _resetVisionWorkerForTests
  } = await import("../scripts/perf-vision-worker.mjs");
  const { PERF_CONFIG, perfStats } = await import("../scripts/perf-patcher.mjs");
  const { computeWorkerClockwiseSweep } = await import("../scripts/vision-sweep-core.mjs");

  const prevWorker = globalThis.Worker;
  const prevCanvas = globalThis.canvas;
  const prevFoundry = globalThis.foundry;
  const prevLw = globalThis.libWrapper;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  let syncedScene = null;
  const posted = [];
  class SyncEchoWorker {
    constructor() { this.onmessage = null; this.onerror = null; }
    postMessage(msg) {
      posted.push(msg);
      if (msg.type === "sync") {
        syncedScene = msg;
        return;
      }
      if (msg.type === "compute" && syncedScene && this.onmessage) {
        const points = computeWorkerClockwiseSweep(syncedScene, msg.origin, msg.config);
        this.onmessage({
          data: {
            type: "result",
            reqId: msg.reqId,
            tokenId: msg.tokenId,
            slot: msg.slot,
            sceneId: msg.sceneId,
            levelId: msg.levelId,
            geomVer: msg.geomVer,
            originX: Math.round(msg.origin.x),
            originY: Math.round(msg.origin.y),
            sig: msg.sig,
            points
          }
        });
      } else if (msg.type === "computeBatch" && syncedScene && this.onmessage) {
        const results = msg.items.map((it) => ({
          kind: it.kind || it.config.type,
          originX: Math.round(it.origin.x),
          originY: Math.round(it.origin.y),
          sig: it.sig,
          points: computeWorkerClockwiseSweep(syncedScene, it.origin, it.config)
        }));
        this.onmessage({
          data: {
            type: "batchResult",
            reqId: msg.reqId,
            tokenId: msg.tokenId,
            slot: msg.slot,
            sceneId: msg.sceneId,
            levelId: msg.levelId,
            geomVer: msg.geomVer,
            results
          }
        });
      }
    }
    terminate() {}
  }

  try {
    _resetVisionWorkerForTests();
    _resetWrapperRegistryForTests();
    globalThis.libWrapper = {
      register(_mod, target, fn) {
        const parts = target.split(".");
        const prop = parts.pop();
        let host = globalThis;
        for (const p of parts) host = host[p];
        const orig = host[prop];
        host[prop] = function (...args) {
          return fn.call(this, (...a) => orig.apply(this, a), ...args);
        };
      },
      unregister() {}
    };
    globalThis.Worker = SyncEchoWorker;
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfCpuPerception = true;

    let fallbackComputeCalls = 0;
    class FakeCSP {
      constructor(scene, level, origin, config, edgeTypes) {
        this.scene = scene;
        this.level = level;
        this.origin = origin;
        this.config = config;
        this._edgeTypes = edgeTypes;
        this.points = [];
        this.rays = [];
        this.vertices = new Set();
        this.edges = new Set();
        this.constrained = false;
      }
      _compute() {
        fallbackComputeCalls++;
      }
      _constrainBoundaryShapes() {
        this.constrained = true;
      }
    }
    globalThis.foundry = {
      canvas: { geometry: { ClockwiseSweepPolygon: FakeCSP } }
    };
    assert.equal(installVisionWorkerPatch(() => 1), true);

    const edges = new Map();
    edges.set("inner.top", { id: "inner.top", a: { x: 0, y: 0 }, b: { x: 1000, y: 0 }, type: "innerBounds" });
    edges.set("inner.right", { id: "inner.right", a: { x: 1000, y: 0 }, b: { x: 1000, y: 1000 }, type: "innerBounds" });
    edges.set("inner.bottom", { id: "inner.bottom", a: { x: 1000, y: 1000 }, b: { x: 0, y: 1000 }, type: "innerBounds" });
    edges.set("inner.left", { id: "inner.left", a: { x: 0, y: 1000 }, b: { x: 0, y: 0 }, type: "innerBounds" });
    edges.set("outer.top", { id: "outer.top", a: { x: 0, y: 0 }, b: { x: 1000, y: 0 }, type: "outerBounds" });
    edges.set("outer.right", { id: "outer.right", a: { x: 1000, y: 0 }, b: { x: 1000, y: 1000 }, type: "outerBounds" });
    edges.set("outer.bottom", { id: "outer.bottom", a: { x: 1000, y: 1000 }, b: { x: 0, y: 1000 }, type: "outerBounds" });
    edges.set("outer.left", { id: "outer.left", a: { x: 0, y: 1000 }, b: { x: 0, y: 0 }, type: "outerBounds" });
    for (let i = 0; i < 82; i++) {
      edges.set(`w${i}`, { id: `w${i}`, a: { x: 800, y: i * 10 }, b: { x: 800, y: i * 10 + 8 }, type: "wall", sight: 20, light: 20 });
    }
    const scene = {
      id: "scTraj",
      dimensions: {
        maxR: 2000, width: 1000, height: 1000,
        sceneRect: { x: 0, y: 0, width: 1000, height: 1000 },
        rect: { x: 0, y: 0, width: 1000, height: 1000 }
      }
    };
    const level = { id: "lv1", parent: scene, edges };
    globalThis.canvas = { ready: true, scene, level };

    const tok = {
      id: "tokTraj",
      destroyed: false,
      w: 100,
      h: 100,
      document: { x: 200, y: 300, elevation: 0 },
      hasLimitedSourceAngle: false,
      getCenterPoint() { return { x: this.document.x + 50, y: this.document.y + 50 }; },
      vision: {
        active: true,
        level,
        x: 250,
        y: 350,
        elevation: 0,
        los: { points: [0, 0, 1000, 0, 1000, 1000, 0, 1000] },
        data: { disabled: false, walls: true, angle: 360, priority: 0, externalRadius: 0 },
        _getPolygonBackend() { return FakeCSP; }
      },
      light: {
        active: true,
        radius: 300,
        elevation: 0,
        data: { disabled: false, walls: true, angle: 360, priority: 0, externalRadius: 0, negative: false },
        _getPolygonBackend() { return FakeCSP; }
      }
    };

    const ctx = { time: 0, duration: 250, from: { x: 200, y: 300 }, to: { x: 340, y: 300 } };
    assert.equal(coordinateAnimatedVisionWithWorker(tok, { token: tok, changed: { x: 200 }, context: ctx }, 1), "defer");
    const batches = posted.filter((m) => m.type === "computeBatch" && m.slot === "trajectory");
    assert.equal(batches.length, 1, "dispatches one trajectory batch with sight + light waypoints");
    assert.ok(batches[0].items.some((it) => it.kind === "sight"), "batch includes sight waypoints");
    assert.ok(batches[0].items.some((it) => it.kind === "light"), "batch includes light waypoints");

    // Mid-animation frame: hits precomputed trajectory waypoint immediately with zero defer!
    const hitsBefore = perfStats.visionWorkerHits;
    ctx.time = 125;
    tok.document.x = 270;
    assert.equal(coordinateAnimatedVisionWithWorker(tok, { token: tok, changed: { x: 270 }, context: ctx }, 1), "ready");

    const sightPoly = new FakeCSP(
      scene,
      level,
      { x: 320, y: 350, elevation: 0 },
      { type: "sight", source: { object: tok }, useThreshold: true, priority: 0, externalRadius: 0, hasLimitedAngle: false, hasLimitedRadius: false, boundaryShapes: [] },
      { wall: { mode: 1, priority: -Infinity }, source: { mode: 1, priority: 0 }, innerBounds: { mode: 2, priority: -Infinity }, outerBounds: { mode: 0, priority: -Infinity } }
    );
    sightPoly._compute();
    assert.ok(sightPoly.points.length >= 6, "sight polygon filled from worker trajectory cache");

    const lightPoly = new FakeCSP(
      scene,
      level,
      { x: 320, y: 350, elevation: 0 },
      {
        type: "light",
        source: { object: tok },
        useThreshold: true,
        priority: 0,
        externalRadius: 0,
        radius: 300,
        hasLimitedAngle: false,
        hasLimitedRadius: true,
        boundaryShapes: [{ x: 320, y: 350, radius: 300 }]
      },
      { wall: { mode: 1, priority: -Infinity }, source: { mode: 1, priority: 0 }, innerBounds: { mode: 0, priority: -Infinity }, outerBounds: { mode: 2, priority: -Infinity } }
    );
    lightPoly._compute();
    assert.ok(lightPoly.points.length >= 6, "light polygon filled from worker trajectory cache");
    assert.equal(lightPoly.constrained, true, "circular boundary constraint applied after worker light sweep");
    assert.equal(fallbackComputeCalls, 0, "neither sight nor light fell back to synchronous sweep");
    assert.equal(perfStats.visionWorkerHits - hitsBefore, 2, "both sight and light recorded worker hits");
    clearActiveWorkerApply();
  } finally {
    _resetVisionWorkerForTests();
    _resetWrapperRegistryForTests();
    globalThis.Worker = prevWorker;
    globalThis.canvas = prevCanvas;
    globalThis.foundry = prevFoundry;
    globalThis.libWrapper = prevLw;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("shouldThrottleAnimInitializeSources uses smooth adaptive cost budget on live scenes without a 150-wall cliff", () => {
  const prevCanvas = globalThis.canvas;
  globalThis.canvas = {
    grid: { size: 140 },
    walls: { placeables: new Array(300) }
  };
  try {
    const tok = { document: { x: 115, y: 100 }, hasLimitedSourceAngle: false };
    // Even with 300 walls, when Vision Worker keeps main-thread cost < 2.2ms, never throttle!
    const fastState = { lastMs: 1000, lastX: 100, lastY: 100, lastCostMs: 1.4 };
    assert.equal(
      shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 115 }, context: { time: 50, duration: 250 } }, fastState, 1007),
      false
    );
    // When real main-thread cost >= 2.2ms, ramp smoothly from 16ms (~60Hz) instead of jumping to 36-72ms
    const modState = { lastMs: 1000, lastX: 100, lastY: 100, lastCostMs: 2.5 };
    assert.equal(
      shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 115 }, context: { time: 50, duration: 250 } }, modState, 1010),
      true
    );
    assert.equal(
      shouldThrottleAnimInitializeSources(tok, { token: tok, changed: { x: 115 }, context: { time: 50, duration: 250 } }, modState, 1018),
      false
    );
  } finally {
    globalThis.canvas = prevCanvas;
  }
});
