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
        if (merger === _merger) _sheetReleaser.schedule(this);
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

  return patched;
}

export function refreshSheetPerfSettings() {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfSheetRenderMerge) {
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
    _sheetReleaser.schedule(app);
  });
}
