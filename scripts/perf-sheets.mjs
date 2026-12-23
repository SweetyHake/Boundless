import { MODULE_ID } from "./utils.mjs";
import {
  PERF_CONFIG,
  perfStats,
  wrapPathMethod
} from "./perf-patcher.mjs";

/**
 * Boundless Sheet Render Coalescing & Minimized Defer (Foundry VTT v14+).
 *
 * Targets D&D 5e actor/item sheets (`BaseActorSheet`, `MultiActorSheet`, `ItemSheet5e`, `ContainerSheet`)
 * and `Tidy 5e` sheets (`CONFIG.TIDY5E.applications.actor.*`, `CONFIG.TIDY5E.applications.item.*`)
 * strictly via `libWrapper`, WITHOUT patching global `ApplicationV2.prototype`.
 *
 * When combat automations (`midi-qol`, `DAE`, `CAT`, `Aura Effects`) fire bursts of updates:
 *  - Normal redraws arriving while a render is in flight coalesce into a single trailing render.
 *  - Every coalesced caller's Promise resolves/rejects with that trailing render.
 *  - `tidy.soft` is preserved only if every coalesced render requested `soft`.
 *  - Minimized sheets defer normal redraws until `maximize()` or feature disable.
 */

const TIDY_MODULE_ID = "tidy5e-sheet";
const MERGED_CONTEXT = "boundlessMergedRender";
const MERGEABLE_KEYS = new Set(["force", "renderContext", "renderData", "tidy"]);

export function normalizeRenderOptions(options, extra) {
  const extraObj = extra && typeof extra === "object" ? extra : null;
  if (typeof options === "boolean") {
    return { ...(extraObj ?? {}), force: options };
  }
  const optObj = options && typeof options === "object" ? options : null;
  if (extraObj && optObj) return { ...extraObj, ...optObj };
  return optObj ? { ...optObj } : (extraObj ? { ...extraObj } : {});
}

export function isSoftTidyRender(normalized) {
  return Boolean(normalized?.tidy?.soft);
}

export function isMergeableRenderOptions(normalized, { allowUpdateUser = false } = {}) {
  if (!normalized || typeof normalized !== "object") return true;
  if (normalized.force) return false;
  for (const key of Object.keys(normalized)) {
    if (!MERGEABLE_KEYS.has(key)) return false;
  }
  if (normalized.tidy !== undefined) {
    if (!normalized.tidy || typeof normalized.tidy !== "object") return false;
    for (const key of Object.keys(normalized.tidy)) {
      if (key !== "soft") return false;
    }
  }
  if (!allowUpdateUser && normalized.renderContext === "updateUser" && !normalized.renderData?.flags?.[TIDY_MODULE_ID]) {
    return false;
  }
  return true;
}

/**
 * Deduplicate target sheet classes and filter out subclasses of another selected class.
 * Wrapping both a parent and subclass would cause re-entrant deadlocks.
 * @param {Array<{ path: string, cls: Function }>} entries
 * @returns {Array<{ path: string, cls: Function }>}
 */
export function selectRootSheetTargets(entries) {
  const unique = [];
  const seenCls = new Set();
  for (const entry of entries ?? []) {
    if (!entry?.path || typeof entry.cls !== "function") continue;
    if (typeof entry.cls.prototype?.render !== "function") continue;
    if (seenCls.has(entry.cls)) continue;
    seenCls.add(entry.cls);
    unique.push(entry);
  }
  return unique.filter(
    (entry) => !unique.some((other) => other.cls !== entry.cls && entry.cls.prototype instanceof other.cls)
  );
}

export function collectDnd5eAndTidySheetTargets(root = globalThis) {
  const candidates = [];

  const dnd5eApps = root?.dnd5e?.applications;
  if (dnd5eApps?.actor?.BaseActorSheet) {
    candidates.push({ path: "dnd5e.applications.actor.BaseActorSheet", cls: dnd5eApps.actor.BaseActorSheet });
  }
  if (dnd5eApps?.actor?.MultiActorSheet) {
    candidates.push({ path: "dnd5e.applications.actor.MultiActorSheet", cls: dnd5eApps.actor.MultiActorSheet });
  }
  if (dnd5eApps?.item?.ItemSheet5e) {
    candidates.push({ path: "dnd5e.applications.item.ItemSheet5e", cls: dnd5eApps.item.ItemSheet5e });
  }
  if (dnd5eApps?.item?.ContainerSheet) {
    candidates.push({ path: "dnd5e.applications.item.ContainerSheet", cls: dnd5eApps.item.ContainerSheet });
  }

  const tidyApps = root?.CONFIG?.TIDY5E?.applications;
  if (tidyApps && typeof tidyApps === "object") {
    for (const group of ["actor", "item"]) {
      const map = tidyApps[group];
      if (!map || typeof map !== "object") continue;
      for (const [key, cls] of Object.entries(map)) {
        if (typeof cls === "function") {
          candidates.push({ path: `CONFIG.TIDY5E.applications.${group}.${key}`, cls });
        }
      }
    }
  }

  return selectRootSheetTargets(candidates);
}

export function collectMultiplayerUiWidgetTargets(root = globalThis) {
  const candidates = [];
  const uiCfg = root?.CONFIG?.ui;
  if (typeof uiCfg?.players === "function") {
    candidates.push({ path: "CONFIG.ui.players", cls: uiCfg.players });
  }
  if (typeof uiCfg?.combat === "function") {
    candidates.push({ path: "CONFIG.ui.combat", cls: uiCfg.combat });
  }
  return selectRootSheetTargets(candidates);
}

export function createSheetRenderMerger({
  isEnabled = () => Boolean(PERF_CONFIG.perfEnabled && PERF_CONFIG.perfSheetRenderMerge),
  shouldDeferMinimized = () => Boolean(PERF_CONFIG.perfSheetDeferMinimized),
  allowUpdateUser = false,
  onMerged = () => { perfStats.sheetRendersMerged++; },
  onDeferred = () => { perfStats.sheetRendersDeferred++; }
} = {}) {
  const states = new WeakMap();
  const touched = new Set();

  const getState = (sheet) => {
    let st = states.get(sheet);
    if (!st) {
      st = { running: 0, entering: false, flushing: false, pending: null, dirty: false };
      states.set(sheet, st);
    }
    return st;
  };

  const flush = (sheet, state) => {
    const pending = state.pending;
    if (!pending) return;

    state.pending = null;
    if (!state.dirty) touched.delete(sheet);

    if (!sheet.rendered) {
      pending.resolve(sheet);
      return;
    }

    if (isEnabled() && shouldDeferMinimized() && sheet.minimized) {
      state.dirty = true;
      touched.add(sheet);
      onDeferred();
      pending.resolve(sheet);
      return;
    }

    const nextArgs = pending.count === 1
      ? pending.args
      : [{ renderContext: MERGED_CONTEXT, ...(pending.soft ? { tidy: { soft: true } } : {}) }, {}];

    let nextPromise;
    state.flushing = true;
    try {
      nextPromise = sheet.render(...nextArgs);
    } catch (err) {
      state.flushing = false;
      pending.reject(err);
      return;
    } finally {
      state.flushing = false;
    }
    Promise.resolve(nextPromise).then(pending.resolve, pending.reject);
  };

  const run = (sheet, wrapped, state, args) => {
    state.running++;
    let promise;
    state.entering = true;
    try {
      promise = wrapped(...args);
    } catch (err) {
      state.running--;
      throw err;
    } finally {
      state.entering = false;
    }

    return (async () => {
      try {
        return await promise;
      } finally {
        state.running--;
        if (state.running === 0) flush(sheet, state);
      }
    })();
  };

  return {
    render(sheet, wrapped, options = {}, extra = {}) {
      if (!isEnabled()) return wrapped(options, extra);

      const state = getState(sheet);
      const args = [options, extra];

      if (state.flushing) {
        state.flushing = false;
        return run(sheet, wrapped, state, args);
      }

      const normalized = normalizeRenderOptions(options, extra);
      if (state.entering || !sheet.rendered || !isMergeableRenderOptions(normalized, { allowUpdateUser })) {
        return run(sheet, wrapped, state, args);
      }

      if (shouldDeferMinimized() && sheet.minimized) {
        state.dirty = true;
        touched.add(sheet);
        onDeferred();
        return Promise.resolve(sheet);
      }

      if (!state.running) {
        return run(sheet, wrapped, state, args);
      }

      if (state.pending) {
        state.pending.count++;
        state.pending.soft = state.pending.soft && isSoftTidyRender(normalized);
        onMerged();
        return state.pending.promise;
      }

      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      state.pending = {
        args,
        count: 1,
        soft: isSoftTidyRender(normalized),
        promise,
        resolve,
        reject
      };
      touched.add(sheet);
      onMerged();
      return promise;
    },

    onClose(sheet) {
      const state = states.get(sheet);
      if (!state) return;
      state.dirty = false;
      if (state.pending) {
        const pending = state.pending;
        state.pending = null;
        pending.resolve(sheet);
      }
      touched.delete(sheet);
    },

    onMaximize(sheet) {
      const state = states.get(sheet);
      if (!state?.dirty || !isEnabled()) return;
      state.dirty = false;
      if (!state.pending) touched.delete(sheet);
      if (sheet.rendered) {
        try { sheet.render(); } catch {}
      }
    },

    settleAll() {
      for (const sheet of Array.from(touched)) {
        const state = states.get(sheet);
        const pending = state?.pending ?? null;
        if (state) {
          state.pending = null;
          state.dirty = false;
        }
        if (!sheet.rendered) {
          pending?.resolve(sheet);
          continue;
        }
        try {
          const result = sheet.render();
          if (pending) Promise.resolve(result).then(pending.resolve, pending.reject);
        } catch (err) {
          pending?.reject(err);
        }
      }
      touched.clear();
    }
  };
}

const RELEASABLE_SHEET_DOCS = new Set(["Actor", "Item", "JournalEntry", "RollTable", "Cards"]);

export function createClosedSheetReleaser({
  isEnabled = () => Boolean(PERF_CONFIG.perfEnabled && PERF_CONFIG.perfSheetRenderMerge),
  delayMs = 30_000,
  onReleased = () => { perfStats.closedSheetsReleased++; }
} = {}) {
  const timers = new Map();

  const cancel = (app) => {
    if (!app) return;
    const tid = timers.get(app);
    if (tid !== undefined) {
      clearTimeout(tid);
      timers.delete(app);
    }
  };

  const releaseNow = (app) => {
    timers.delete(app);
    if (!isEnabled() || !app) return false;
    if (app.rendered) return false;
    if (typeof app.state === "number" && app.state > 0) return false;
    if (app.element?.isConnected) return false;
    const doc = app.document;
    if (!doc || doc._sheet !== app) return false;
    const docName = doc.documentName ?? doc.constructor?.documentName;
    if (!RELEASABLE_SHEET_DOCS.has(docName)) return false;
    if (doc.apps && app.id && (app.id in doc.apps)) return false;
    try {
      doc._sheet = null;
      if (globalThis.ui?.activeWindow === app) {
        try { globalThis.ui.activeWindow = null; } catch {}
      }
      onReleased(app, doc);
      return true;
    } catch {
      return false;
    }
  };

  return {
    schedule(app) {
      if (!isEnabled() || !app) return false;
      const doc = app.document;
      if (!doc || doc._sheet !== app) return false;
      const docName = doc.documentName ?? doc.constructor?.documentName;
      if (!RELEASABLE_SHEET_DOCS.has(docName)) return false;
      cancel(app);
      const tid = setTimeout(() => {
        releaseNow(app);
      }, Math.max(0, Number(delayMs) || 0));
      timers.set(app, tid);
      return true;
    },
    cancel,
    releaseNow,
    clearAll() {
      for (const tid of timers.values()) clearTimeout(tid);
      timers.clear();
    },
    get pendingCount() {
      return timers.size;
    }
  };
}

let _installed = false;
const _patchedClasses = new Set();
const _merger = createSheetRenderMerger();
const _sheetReleaser = createClosedSheetReleaser();
const _widgetMerger = createSheetRenderMerger({
  shouldDeferMinimized: () => false,
  allowUpdateUser: true,
  onMerged: () => { perfStats.uiWidgetRendersMerged++; }
});

const HP_INDEPENDENT_TABS = new Set([
  "spells",
  "inventory",
  "features",
  "effects",
  "biography",
  "bastion",
  "renown",
  "specialTraits"
]);

export function isHpOnlyActorRender(options) {
  if (!options || options.renderContext !== "updateActor") return false;
  const data = options.renderData;
  if (!data || typeof data !== "object") return false;
  let hasSystem = false;
  for (const k of Object.keys(data)) {
    if (k === "_id" || k === "_stats") continue;
    if (k === "system") { hasSystem = true; continue; }
    return false;
  }
  if (!hasSystem || !data.system || typeof data.system !== "object") return false;
  const sysKeys = Object.keys(data.system);
  if (sysKeys.length !== 1 || sysKeys[0] !== "attributes") return false;
  const attrs = data.system.attributes;
  if (!attrs || typeof attrs !== "object") return false;
  const attrKeys = Object.keys(attrs);
  return attrKeys.length === 1 && attrKeys[0] === "hp";
}

function disableStaleSectionInputs(section) {
  const inputs = section?.querySelectorAll?.("input, select, textarea");
  if (!inputs?.length) return 0;
  let disabled = 0;
  for (let i = 0; i < inputs.length; i++) {
    const el = inputs[i];
    if (!el || el.disabled) continue;
    el.disabled = true;
    el.dataset.blStaleDisabled = "1";
    disabled++;
  }
  return disabled;
}

function restoreStaleSectionInputs(section) {
  const inputs = section?.querySelectorAll?.("[data-bl-stale-disabled]");
  if (!inputs?.length) return;
  for (let i = 0; i < inputs.length; i++) {
    const el = inputs[i];
    if (!el) continue;
    el.disabled = false;
    delete el.dataset.blStaleDisabled;
  }
}

export function createLazyHiddenTabsController({
  isEnabled = () => Boolean(PERF_CONFIG.perfEnabled && PERF_CONFIG.perfSheetRenderMerge),
  onDeferred = () => { perfStats.sheetHiddenTabsDeferred++; }
} = {}) {
  const dirtyBySheet = new WeakMap();
  const activeSheets = new Set();

  const getTabPartIds = (sheet) => {
    const rawTabs = sheet?.constructor?.TABS;
    if (!rawTabs) return null;
    const ids = new Set();
    if (Array.isArray(rawTabs)) {
      for (const t of rawTabs) {
        if (typeof t?.tab === "string" && t.tab) ids.add(t.tab);
      }
    } else if (typeof rawTabs === "object") {
      const primary = rawTabs.primary?.tabs;
      if (Array.isArray(primary)) {
        for (const t of primary) {
          if (typeof t?.id === "string" && t.id) ids.add(t.id);
          else if (typeof t?.tab === "string" && t.tab) ids.add(t.tab);
        }
      }
    }
    return ids.size > 1 ? ids : null;
  };

  return {
    filterRenderParts(sheet, options, callerSpecifiedParts) {
      if (!sheet || !options) return 0;
      if (!isEnabled()) {
        dirtyBySheet.delete(sheet);
        activeSheets.delete(sheet);
        return 0;
      }
      if (options.isFirstRender || !sheet.rendered || !sheet.element || sheet.actor?.limited) {
        dirtyBySheet.delete(sheet);
        activeSheets.delete(sheet);
        return 0;
      }
      if (sheet.element.classList?.contains?.("tidy5e-sheet")) return 0;
      if (!Array.isArray(options.parts) || !options.parts.length) return 0;

      if (callerSpecifiedParts) {
        const existing = dirtyBySheet.get(sheet);
        if (existing) {
          for (const p of options.parts) existing.delete(p);
          if (!existing.size) {
            dirtyBySheet.delete(sheet);
            activeSheets.delete(sheet);
          }
        }
        for (let i = 0; i < options.parts.length; i++) {
          const p = options.parts[i];
          if (/^[A-Za-z0-9_-]+$/.test(p)) {
            const sec = sheet.element.querySelector?.(`[data-application-part="${p}"]`);
            if (sec) restoreStaleSectionInputs(sec);
          }
        }
        return 0;
      }

      const tabIds = getTabPartIds(sheet);
      const activeTab = sheet.tabGroups?.primary;
      if (!tabIds || !activeTab || !tabIds.has(activeTab)) return 0;

      // Always ensure the currently visible active tab has no lingering stale-disabled inputs
      if (/^[A-Za-z0-9_-]+$/.test(activeTab)) {
        const activeSec = sheet.element.querySelector?.(`[data-application-part="${activeTab}"]`);
        if (activeSec) restoreStaleSectionInputs(activeSec);
      }

      let dirty = dirtyBySheet.get(sheet);
      const hpOnly = isHpOnlyActorRender(options);
      const nextParts = [];
      let deferred = 0;

      for (let i = 0; i < options.parts.length; i++) {
        const partId = options.parts[i];
        if (!tabIds.has(partId) || partId === activeTab || !/^[A-Za-z0-9_-]+$/.test(partId)) {
          nextParts.push(partId);
          dirty?.delete(partId);
          continue;
        }
        const section = sheet.element.querySelector?.(`[data-application-part="${partId}"]`);
        if (section && section.classList?.contains?.("tab") && !section.classList?.contains?.("active")) {
          // If only HP changed and this hidden tab does not display HP, keep its intact DOM clean
          // so switching to it later is instant (0ms) instead of rebuilding 5000+ DOM nodes.
          if (hpOnly && HP_INDEPENDENT_TABS.has(partId) && !dirty?.has(partId)) {
            deferred++;
            onDeferred(partId, sheet);
            continue;
          }
          // Disable inputs inside the skipped hidden tab WITHOUT removing its DOM structure:
          // FormDataExtended ignores disabled controls (no stale-value overwrite), while sheet
          // `_onRender` hooks (e.g. dnd5e `_renderAttunement`, Gridventory) still find expected nodes.
          disableStaleSectionInputs(section);
          if (!dirty) {
            dirty = new Set();
            dirtyBySheet.set(sheet, dirty);
          }
          dirty.add(partId);
          activeSheets.add(sheet);
          deferred++;
          onDeferred(partId, sheet);
        } else {
          nextParts.push(partId);
          dirty?.delete(partId);
        }
      }

      if (deferred > 0) options.parts = nextParts;
      if (dirty && !dirty.size) {
        dirtyBySheet.delete(sheet);
        activeSheets.delete(sheet);
      }
      return deferred;
    },

    onTabChanged(sheet, tab, group) {
      if (!sheet || !tab || (group && group !== "primary")) return false;
      if (/^[A-Za-z0-9_-]+$/.test(tab)) {
        const sec = sheet.element?.querySelector?.(`[data-application-part="${tab}"]`);
        if (sec) restoreStaleSectionInputs(sec);
      }
      const dirty = dirtyBySheet.get(sheet);
      if (!dirty?.has(tab)) return false;
      dirty.delete(tab);
      if (!dirty.size) {
        dirtyBySheet.delete(sheet);
        activeSheets.delete(sheet);
      }
      if (sheet.rendered && !sheet.minimized) {
        try {
          sheet.render({ parts: [tab] });
          return true;
        } catch {}
      }
      return false;
    },

    onClose(sheet) {
      dirtyBySheet.delete(sheet);
      activeSheets.delete(sheet);
    },

    hasDirtyTab(sheet, tab) {
      return Boolean(dirtyBySheet.get(sheet)?.has(tab));
    },

    flushAll() {
      for (const sheet of Array.from(activeSheets)) {
        const dirty = dirtyBySheet.get(sheet);
        dirtyBySheet.delete(sheet);
        activeSheets.delete(sheet);
        if (!dirty?.size || !sheet.rendered) continue;
        for (const tabId of dirty) {
          const sec = sheet.element?.querySelector?.(`[data-application-part="${tabId}"]`);
          if (sec) restoreStaleSectionInputs(sec);
        }
        try {
          sheet.render({ parts: Array.from(dirty) });
        } catch {}
      }
    }
  };
}

const _lazyHiddenTabs = createLazyHiddenTabsController();
let _lazyTabsPatched = false;

export function patchActorSheetLazyHiddenTabs() {
  if (_lazyTabsPatched) return true;
  const BaseActorSheet = globalThis.dnd5e?.applications?.actor?.BaseActorSheet;
  if (
    typeof BaseActorSheet?.prototype?._configureRenderOptions !== "function" ||
    typeof BaseActorSheet?.prototype?.changeTab !== "function"
  ) {
    return false;
  }

  const basePath = "dnd5e.applications.actor.BaseActorSheet.prototype";
  const okOpts = wrapPathMethod(`${basePath}._configureRenderOptions`, async function (wrapped, options) {
    const callerSpecifiedParts = Array.isArray(options?.parts) && options.parts.length > 0;
    const res = await wrapped(options);
    _lazyHiddenTabs.filterRenderParts(this, options, callerSpecifiedParts);
    return res;
  }, { key: "sheets:lazyHiddenTabsOptions", type: "WRAPPER", perfMode: "FAST" });

  const okTab = wrapPathMethod(`${basePath}.changeTab`, function (wrapped, tab, group, options) {
    const res = wrapped(tab, group, options);
    _lazyHiddenTabs.onTabChanged(this, tab, group);
    return res;
  }, { key: "sheets:lazyHiddenTabsChangeTab", type: "WRAPPER", perfMode: "FAST", ignoreConflictsWith: ["gridventory"] });

  if (okOpts && okTab) _lazyTabsPatched = true;
  return _lazyTabsPatched;
}

export function _resetLazyHiddenTabsForTests() {
  _lazyTabsPatched = false;
  _lazyHiddenTabs.flushAll();
}

function patchDiscoveredSheetClasses() {
  const targets = [
    ...collectDnd5eAndTidySheetTargets(globalThis).map(t => ({ ...t, merger: _merger, prefix: "sheets" })),
    ...collectMultiplayerUiWidgetTargets(globalThis).map(t => ({ ...t, merger: _widgetMerger, prefix: "widgets" }))
  ];
  let patched = 0;

  for (const { path, cls, merger, prefix } of targets) {
    if (_patchedClasses.has(cls)) continue;
    // Skip if a parent of this class was already patched in an earlier lifecycle pass.
    let parentPatched = false;
    for (const prev of _patchedClasses) {
      if (cls.prototype instanceof prev) {
        parentPatched = true;
        break;
      }
    }
    if (parentPatched) continue;

    const renderPath = `${path}.prototype.render`;
    const ignoreConflictsWith = path === "dnd5e.applications.actor.BaseActorSheet" ? ["gridventory"] : undefined;
    const okRender = wrapPathMethod(renderPath, function (wrapped, options, extra) {
      if (merger === _merger) _sheetReleaser.cancel(this);
      return merger.render(this, wrapped, options, extra);
    }, { key: `${prefix}:${path}:render`, type: "MIXED", ignoreConflictsWith });
    if (!okRender) continue;

    if (typeof cls.prototype?.close === "function") {
      wrapPathMethod(`${path}.prototype.close`, function () {
        merger.onClose(this);
        if (merger === _merger) {
          _lazyHiddenTabs.onClose(this);
          _sheetReleaser.schedule(this);
        }
      }, { key: `${prefix}:${path}:close`, type: "LISTENER" });
    }
    if (merger === _merger && typeof cls.prototype?.maximize === "function") {
      wrapPathMethod(`${path}.prototype.maximize`, async function (wrapped, ...args) {
        const res = await wrapped(...args);
        merger.onMaximize(this);
        return res;
      }, { key: `${prefix}:${path}:maximize`, type: "WRAPPER" });
    }

    _patchedClasses.add(cls);
    patched++;
  }

  patchActorSheetLazyHiddenTabs();
  return patched;
}

export function refreshSheetPerfSettings() {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfSheetRenderMerge) {
    _lazyHiddenTabs.flushAll();
    _merger.settleAll();
    _widgetMerger.settleAll();
    _sheetReleaser.clearAll();
  }
}

export function installSheetPerfEngine() {
  if (_installed) return;
  _installed = true;

  patchDiscoveredSheetClasses();
  Hooks.once("ready", () => {
    patchDiscoveredSheetClasses();
  });
  Hooks.on("renderApplicationV2", (app) => {
    _sheetReleaser.cancel(app);
  });
  Hooks.on("closeApplicationV2", (app) => {
    _lazyHiddenTabs.onClose(app);
    _sheetReleaser.schedule(app);
  });
}
