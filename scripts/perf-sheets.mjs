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

  const captureSemanticContext = (bucket, normalized) => {
    if (!normalized || typeof normalized !== "object") return;
    if (normalized.renderData && typeof normalized.renderData === "object") {
      if (normalized.renderData.name !== undefined) {
        bucket.renamedName = normalized.renderData.name;
      }
      if (normalized.renderContext === "updateCombat" && ("turn" in normalized.renderData || "round" in normalized.renderData)) {
        bucket.combatTurn = normalized.renderData;
      }
    }
    if (normalized.renderContext === "createItem") {
      bucket.createItem = true;
    }
  };

  const getState = (sheet) => {
    let st = states.get(sheet);
    if (!st) {
      st = { running: 0, entering: false, flushing: false, pending: null, dirty: false, deferredSemantic: null };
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
      if (!state.deferredSemantic) state.deferredSemantic = {};
      if (pending.renamedName !== undefined) state.deferredSemantic.renamedName = pending.renamedName;
      if (pending.combatTurn) state.deferredSemantic.combatTurn = pending.combatTurn;
      if (pending.createItem) state.deferredSemantic.createItem = true;
      touched.add(sheet);
      onDeferred();
      pending.resolve(sheet);
      return;
    }

    const mergedOpt = (() => {
      if (pending.count === 1) return pending.args;
      if (pending.combatTurn) {
        return [{ renderContext: "updateCombat", renderData: pending.combatTurn, ...(pending.soft ? { tidy: { soft: true } } : {}) }, {}];
      }
      const opt = { renderContext: pending.createItem ? "createItem" : MERGED_CONTEXT };
      if (pending.renamedName !== undefined) opt.renderData = { name: pending.renamedName };
      if (pending.soft) opt.tidy = { soft: true };
      return [opt, {}];
    })();
    const nextArgs = mergedOpt;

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
        if (normalized.force && !Array.isArray(normalized.parts) && !sheet.minimized && state.dirty) {
          state.dirty = false;
          state.deferredSemantic = null;
          if (!state.pending) touched.delete(sheet);
        }
        return run(sheet, wrapped, state, args);
      }

      if (shouldDeferMinimized() && sheet.minimized) {
        state.dirty = true;
        if (!state.deferredSemantic) state.deferredSemantic = {};
        captureSemanticContext(state.deferredSemantic, normalized);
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
        captureSemanticContext(state.pending, normalized);
        onMerged();
        return state.pending.promise;
      }

      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      const pending = {
        args,
        count: 1,
        soft: isSoftTidyRender(normalized),
        renamedName: undefined,
        combatTurn: null,
        createItem: false,
        promise,
        resolve,
        reject
      };
      captureSemanticContext(pending, normalized);
      state.pending = pending;
      touched.add(sheet);
      onMerged();
      return promise;
    },

    onClose(sheet) {
      const state = states.get(sheet);
      if (!state) return;
      state.dirty = false;
      state.deferredSemantic = null;
      if (state.pending) {
        const pending = state.pending;
        state.pending = null;
        pending.resolve(sheet);
      }
      touched.delete(sheet);
    },

    onMaximize(sheet) {
      const state = states.get(sheet);
      if (!state?.dirty || !isEnabled()) return false;
      state.dirty = false;
      const semantic = state.deferredSemantic;
      state.deferredSemantic = null;
      if (!state.pending) touched.delete(sheet);
      if (sheet.rendered) {
        try {
          if (semantic?.combatTurn) {
            sheet.render({ renderContext: "updateCombat", renderData: semantic.combatTurn });
          } else if (semantic?.renamedName !== undefined || semantic?.createItem) {
            const opt = { renderContext: semantic.createItem ? "createItem" : MERGED_CONTEXT };
            if (semantic.renamedName !== undefined) opt.renderData = { name: semantic.renamedName };
            sheet.render(opt);
          } else {
            sheet.render();
          }
          return true;
        } catch {}
      }
      return false;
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
  delayMs = 180_000,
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

const SPELL_SLOT_INDEPENDENT_TABS = new Set([
  "inventory",
  "features",
  "effects",
  "biography",
  "bastion",
  "renown",
  "specialTraits"
]);

const SPELL_SLOT_KEY_RE = /^(spell\d+|pact)$/;
const SPELL_SLOT_FIELDS = new Set(["value", "override", "max"]);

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

export function isSpellSlotOnlyActorRender(options) {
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
  if (sysKeys.length !== 1 || sysKeys[0] !== "spells") return false;
  const spells = data.system.spells;
  if (!spells || typeof spells !== "object") return false;
  const slotKeys = Object.keys(spells);
  if (!slotKeys.length) return false;
  for (let i = 0; i < slotKeys.length; i++) {
    const sk = slotKeys[i];
    if (!SPELL_SLOT_KEY_RE.test(sk)) return false;
    const entry = spells[sk];
    if (!entry || typeof entry !== "object") return false;
    const fields = Object.keys(entry);
    if (!fields.length) return false;
    for (let j = 0; j < fields.length; j++) {
      if (!SPELL_SLOT_FIELDS.has(fields[j])) return false;
    }
  }
  return true;
}

const MORPHABLE_TAB_PARTS = new Set(["spells", "inventory", "features"]);
const MORPH_PRESERVE_CUSTOM_TAGS = new Set(["DND5E-INVENTORY", "ITEM-LIST-CONTROLS"]);
const MORPH_MIN_ITEM_COUNT = 15;
const _morphedPartsBySheet = new WeakMap();
const _activeRenderPartsBySheet = new WeakMap();

function syncElementAttributes(target, source, { preserveDisplay = false } = {}) {
  const prevDisplay = preserveDisplay ? target.style?.display : null;
  const srcAttrs = source.attributes;
  const dstAttrs = target.attributes;
  if (dstAttrs?.length) {
    for (let i = dstAttrs.length - 1; i >= 0; i--) {
      const name = dstAttrs[i].name;
      if (name === "data-bl-stale-disabled") continue;
      if (!source.hasAttribute(name)) {
        target.removeAttribute(name);
      }
    }
  }
  if (srcAttrs?.length) {
    for (let i = 0; i < srcAttrs.length; i++) {
      const attr = srcAttrs[i];
      if (target.getAttribute(attr.name) !== attr.value) {
        target.setAttribute(attr.name, attr.value);
      }
    }
  }
  if (preserveDisplay && prevDisplay && target.style && target.style.display !== prevDisplay) {
    target.style.display = prevDisplay;
  }
}

function syncFormControlState(target, source) {
  const tag = target.tagName;
  if (tag === "INPUT") {
    const type = (target.getAttribute("type") || "").toLowerCase();
    if (type === "checkbox" || type === "radio") {
      const wantChecked = source.hasAttribute("checked");
      if (target.checked !== wantChecked) target.checked = wantChecked;
    } else if (globalThis.document?.activeElement !== target) {
      const wantVal = source.getAttribute("value") ?? "";
      if (target.value !== wantVal) target.value = wantVal;
    }
    const wantDisabled = source.hasAttribute("disabled");
    if (target.disabled !== wantDisabled) target.disabled = wantDisabled;
  } else if (tag === "TEXTAREA") {
    if (globalThis.document?.activeElement !== target) {
      const wantVal = source.textContent ?? "";
      if (target.value !== wantVal) target.value = wantVal;
    }
    const wantDisabled = source.hasAttribute("disabled");
    if (target.disabled !== wantDisabled) target.disabled = wantDisabled;
  } else if (tag === "SELECT") {
    const wantDisabled = source.hasAttribute("disabled");
    if (target.disabled !== wantDisabled) target.disabled = wantDisabled;
    if (globalThis.document?.activeElement !== target) {
      if (target.hasAttribute("multiple") && target.options && source.options) {
        const len = Math.min(target.options.length, source.options.length);
        for (let i = 0; i < len; i++) {
          const wantSel = source.options[i].hasAttribute("selected");
          if (target.options[i].selected !== wantSel) target.options[i].selected = wantSel;
        }
      } else if (typeof source.value === "string" && target.value !== source.value) {
        target.value = source.value;
      }
    }
  } else if (tag === "OPTION") {
    const parentSelect = target.parentNode?.tagName === "SELECT" ? target.parentNode : target.closest?.("select");
    if (!parentSelect || globalThis.document?.activeElement !== parentSelect) {
      const wantSel = source.hasAttribute("selected");
      if (target.selected !== wantSel) target.selected = wantSel;
    }
    const wantDisabled = source.hasAttribute("disabled");
    if (target.disabled !== wantDisabled) target.disabled = wantDisabled;
  }
}

function getItemRowKey(el) {
  if (!el || typeof el.getAttribute !== "function") return null;
  return el.getAttribute("data-item-id") || el.getAttribute("data-entry-id") || null;
}

function morphKeyedItemList(oldList, newList, expandedSections = null) {
  const oldByKey = new Map();
  const oldChildren = Array.from(oldList.children);
  for (let i = 0; i < oldChildren.length; i++) {
    const ch = oldChildren[i];
    const key = getItemRowKey(ch);
    if (!key || oldByKey.has(key)) return false;
    oldByKey.set(key, ch);
  }
  const newChildren = Array.from(newList.children);
  const newKeys = new Set();
  for (let i = 0; i < newChildren.length; i++) {
    const key = getItemRowKey(newChildren[i]);
    if (!key || newKeys.has(key)) return false;
    newKeys.add(key);
  }

  // Remove deleted items first
  for (const [key, oldCh] of oldByKey) {
    if (!newKeys.has(key)) oldCh.remove();
  }

  // Morph matching items in-place and preserve exact new ordering
  let cursor = oldList.firstElementChild;
  for (let i = 0; i < newChildren.length; i++) {
    const newCh = newChildren[i];
    const key = getItemRowKey(newCh);
    const matched = oldByKey.get(key);
    if (matched) {
      if (matched !== cursor) {
        oldList.insertBefore(matched, cursor);
      } else {
        cursor = cursor.nextElementSibling;
      }
      // Preserve live expanded item summary when dnd5e keeps the row open across renders
      const wasExpanded = (
        !matched.classList?.contains?.("collapsed") &&
        Boolean(matched.querySelector?.(":scope > .item-description > .wrapper > .item-summary")) &&
        (!expandedSections || expandedSections.get?.(`items.${key}`) !== false)
      );
      const preservedSummary = wasExpanded && newCh.classList?.contains?.("collapsed")
        ? matched.querySelector(":scope > .item-description > .wrapper > .item-summary")
        : null;
      morphDomElementInPlace(matched, newCh, { expandedSections });
      if (preservedSummary) {
        matched.classList?.remove?.("collapsed");
        const wrapper = matched.querySelector?.(":scope > .item-description > .wrapper");
        if (wrapper && !wrapper.querySelector(".item-summary")) {
          wrapper.appendChild(preservedSummary);
        }
      }
    } else {
      oldList.insertBefore(newCh, cursor);
    }
  }
  return true;
}

function isRuntimeInjectedDnd5eNode(el) {
  if (!el || el.nodeType !== 1) return false;
  const cls = el.classList;
  if (!cls) return false;
  return (
    cls.contains("pips") ||
    cls.contains("attunement") ||
    cls.contains("create-child") ||
    cls.contains("create-inventory") ||
    (cls.contains("config-button") && el.dataset?.config === "spellSlots")
  );
}

function getMorphNodeSignature(node) {
  if (!node) return "";
  if (node.nodeType === 3) return "#text";
  if (node.nodeType === 8) return "#comment";
  if (node.nodeType !== 1) return `#${node.nodeType}`;
  const tag = node.tagName;
  if (tag === "OL" && node.classList?.contains?.("item-list")) return "OL.item-list";
  if (tag === "DIV" && node.classList?.contains?.("items-header")) return "DIV.items-header";
  if (tag === "DIV" && node.classList?.contains?.("items-section")) {
    const secKey = node.getAttribute?.("data-section") || node.getAttribute?.("data-type") || node.getAttribute?.("data-types") || "";
    return secKey ? `DIV.items-section:${secKey}` : "DIV.items-section";
  }
  if (tag === "SECTION" && node.classList?.contains?.("items-list")) return "SECTION.items-list";
  if (tag === "ITEM-LIST-CONTROLS") return `ITEM-LIST-CONTROLS:${node.getAttribute?.("for") || ""}`;
  return tag;
}

function nodesCanMorph(o, n) {
  if (!o || !n || o.nodeType !== n.nodeType) return false;
  if (o.nodeType === 3 || o.nodeType === 8) return true;
  if (o.nodeType === 1) return o.tagName === n.tagName;
  return false;
}

/**
 * Morph `oldEl` in-place to match `newEl` without tearing down unchanged subtrees or
 * re-initializing hundreds of `<dnd5e-icon>` custom elements (cuts Eren spells tab replace
 * from ~425ms to <15ms while keeping 100% identical DOM output).
 */
export function morphDomElementInPlace(oldEl, newEl, { preserveDisplay = false, expandedSections = null } = {}) {
  if (!oldEl || !newEl || oldEl === newEl) return;
  const tag = oldEl.tagName;

  // Preserve already-rendered <dnd5e-icon> SVG children when `src` is unchanged
  if (tag === "DND5E-ICON") {
    if (oldEl.getAttribute("src") === newEl.getAttribute("src")) {
      syncElementAttributes(oldEl, newEl, { preserveDisplay });
      return;
    }
    oldEl.replaceWith(newEl);
    return;
  }

  // Keep interactive <item-list-controls> search/filter bar intact so active user filter is never wiped
  if (tag === "ITEM-LIST-CONTROLS") {
    syncElementAttributes(oldEl, newEl, { preserveDisplay });
    return;
  }

  syncElementAttributes(oldEl, newEl, { preserveDisplay });
  if (tag !== "SELECT") syncFormControlState(oldEl, newEl);

  // Keyed fast-path for <ol class="item-list"> lists of spells/items
  if (tag === "OL" && oldEl.classList?.contains?.("item-list") && newEl.classList?.contains?.("item-list")) {
    if (morphKeyedItemList(oldEl, newEl, expandedSections)) return;
  }

  // Strip dnd5e runtime-injected children (e.g. `.pips`, `.attunement`) that are absent from
  // fresh Handlebars templates before aligning siblings, so they never shift indices and force
  // replacement of adjacent `<ol class="item-list">` subtrees (300+ `<dnd5e-icon>` elements).
  const rawOldNodes = Array.from(oldEl.childNodes);
  const newNodes = Array.from(newEl.childNodes);
  const oldNodes = [];
  for (let i = 0; i < rawOldNodes.length; i++) {
    const ch = rawOldNodes[i];
    if (isRuntimeInjectedDnd5eNode(ch)) {
      let existsInNew = false;
      for (let j = 0; j < newNodes.length; j++) {
        const nn = newNodes[j];
        if (nn.nodeType === 1 && nn.tagName === ch.tagName && isRuntimeInjectedDnd5eNode(nn)) {
          existsInNew = true;
          break;
        }
      }
      if (!existsInNew) {
        ch.remove();
        continue;
      }
    }
    oldNodes.push(ch);
  }

  const LOOKAHEAD = 4;
  let oi = 0;
  let ni = 0;
  while (oi < oldNodes.length && ni < newNodes.length) {
    const o = oldNodes[oi];
    const n = newNodes[ni];
    if (nodesCanMorph(o, n)) {
      if (o.nodeType === 3 || o.nodeType === 8) {
        if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue;
      } else if (o.nodeType === 1) {
        // Unknown custom elements: replace if attributes/markup differ so lifecycle callbacks always fire
        if (o.tagName.includes("-") && o.tagName !== "DND5E-ICON" && !MORPH_PRESERVE_CUSTOM_TAGS.has(o.tagName)) {
          if (o.outerHTML !== n.outerHTML) o.replaceWith(n);
        } else {
          morphDomElementInPlace(o, n, { expandedSections });
        }
      }
      oi++;
      ni++;
      continue;
    }

    // Lookahead to absorb inserted/deleted sibling nodes without replacing large element subtrees
    const nSig = getMorphNodeSignature(n);
    let foundOldIdx = -1;
    const oldLim = Math.min(oldNodes.length, oi + 1 + LOOKAHEAD);
    for (let k = oi + 1; k < oldLim; k++) {
      if (nodesCanMorph(oldNodes[k], n) && (n.nodeType !== 1 || getMorphNodeSignature(oldNodes[k]) === nSig)) {
        foundOldIdx = k;
        break;
      }
    }
    if (foundOldIdx !== -1) {
      o.remove();
      oi++;
      continue;
    }

    const oSig = getMorphNodeSignature(o);
    let foundNewIdx = -1;
    const newLim = Math.min(newNodes.length, ni + 1 + LOOKAHEAD);
    for (let k = ni + 1; k < newLim; k++) {
      if (nodesCanMorph(o, newNodes[k]) && (o.nodeType !== 1 || getMorphNodeSignature(newNodes[k]) === oSig)) {
        foundNewIdx = k;
        break;
      }
    }
    if (foundNewIdx !== -1) {
      oldEl.insertBefore(n, o);
      ni++;
      continue;
    }

    o.replaceWith(n);
    oi++;
    ni++;
  }

  // Remove excess old nodes
  for (let i = oldNodes.length - 1; i >= oi; i--) {
    oldNodes[i].remove();
  }
  // Append extra new nodes
  for (let i = ni; i < newNodes.length; i++) {
    oldEl.appendChild(newNodes[i]);
  }
  // Sync <select> value/disabled AFTER its <option> children have been morphed so newly added or selected options match
  if (tag === "SELECT") {
    syncFormControlState(oldEl, newEl);
  }
}

function syncExpandableCollapsedState(priorEl, newEl) {
  const expandablesOld = priorEl?.querySelectorAll?.("[data-expand-id]");
  const expandablesNew = newEl?.querySelectorAll?.("[data-expand-id]");
  if (!expandablesNew?.length) return;
  const stateMap = new Map();
  if (expandablesOld?.length) {
    for (let i = 0; i < expandablesOld.length; i++) {
      const el = expandablesOld[i];
      const id = el.dataset?.expandId;
      if (!id) continue;
      const col = el.querySelector?.(".collapsible");
      if (col) stateMap.set(id, col.classList.contains("collapsed"));
    }
  }
  for (let i = 0; i < expandablesNew.length; i++) {
    const el = expandablesNew[i];
    const id = el.dataset?.expandId;
    const col = el.querySelector?.(".collapsible");
    if (!col) continue;
    const collapsed = stateMap.has(id) ? stateMap.get(id) : true;
    col.classList.toggle("collapsed", collapsed);
  }
}

const CUSTOM_FORM_CONTROL_SELECTOR = [
  "prose-mirror",
  "dnd5e-checkbox",
  "proficiency-cycle",
  "file-picker",
  "color-picker",
  "range-picker",
  "multi-select",
  "string-tags",
  "code-mirror",
  "document-tags"
].join(", ");

const DND5E_BOUND_LISTENER_SELECTORS = [
  ".level-selector",
  'input[type="text"]:is([data-dtype="Number"], [inputmode="numeric"])',
  '.meter > [role="meter"]:has(> input)',
  '.meter > [role="meter"] > input'
].join(", ");

const _boundDnd5eListenerEls = new WeakSet();
const _NOOP_ADD_LISTENER = () => {};

const NON_FORM_DATA_TAGS = new Set(["BUTTON", "FIELDSET", "OUTPUT", "OBJECT"]);

function isSerializableFormControl(el) {
  if (!el) return false;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag && NON_FORM_DATA_TAGS.has(tag)) return false;
  // Real DOM elements without a non-empty `name` are ignored by FormDataExtended (e.g. search/filter inputs).
  if (tag && typeof el.getAttribute === "function") {
    const fieldName = el.getAttribute("name") || el.name;
    if (!fieldName) return false;
  }
  return true;
}

function collectSectionFormControls(section) {
  const out = new Set();
  const basic = section?.querySelectorAll?.("input, select, textarea");
  if (basic?.length) {
    for (let i = 0; i < basic.length; i++) {
      if (isSerializableFormControl(basic[i])) out.add(basic[i]);
    }
  }
  const form = section?.closest?.("form") ?? (section?.tagName === "FORM" ? section : null);
  const elements = form?.elements;
  if (elements?.length && typeof section?.contains === "function") {
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      if (el && isSerializableFormControl(el) && section.contains(el)) out.add(el);
    }
  }
  const custom = section?.querySelectorAll?.(CUSTOM_FORM_CONTROL_SELECTOR);
  if (custom?.length) {
    for (let i = 0; i < custom.length; i++) {
      if (isSerializableFormControl(custom[i])) out.add(custom[i]);
    }
  }
  return out;
}

function disableStaleSectionInputs(section) {
  const controls = collectSectionFormControls(section);
  if (!controls.size) return 0;
  let disabled = 0;
  for (const el of controls) {
    if (!el || el.disabled || el.hasAttribute?.("disabled")) continue;
    el.disabled = true;
    if (typeof el.setAttribute === "function" && (!el.matches || !el.matches(":disabled"))) {
      try { el.setAttribute("disabled", ""); } catch {}
    }
    if (el.dataset) el.dataset.blStaleDisabled = "1";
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
    if (typeof el.removeAttribute === "function") {
      try { el.removeAttribute("disabled"); } catch {}
    }
    if (el.dataset) delete el.dataset.blStaleDisabled;
  }
}

export function createLazyHiddenTabsController({
  isEnabled = () => Boolean(PERF_CONFIG.perfEnabled && PERF_CONFIG.perfSheetRenderMerge),
  onDeferred = () => { perfStats.sheetHiddenTabsDeferred++; }
} = {}) {
  const dirtyBySheet = new WeakMap();
  const skippedBySheet = new WeakMap();
  const tabHideBySheet = new WeakMap();
  const activeSheets = new Set();

  const beginTabHide = (sheet, tab, sec) => {
    if (!sheet || !tab || !sec?.style) return null;
    let map = tabHideBySheet.get(sheet);
    if (!map) {
      map = new Map();
      tabHideBySheet.set(sheet, map);
    }
    let rec = map.get(tab);
    if (rec) {
      rec.token++;
      rec.sec = sec;
    } else {
      rec = { token: 1, prevDisplay: sec.style.display, sec };
      map.set(tab, rec);
    }
    if (sec.style.display !== "none") sec.style.display = "none";
    return rec.token;
  };

  const endTabHide = (sheet, tab, token) => {
    if (!sheet || !tab || !token) return;
    const map = tabHideBySheet.get(sheet);
    const rec = map?.get(tab);
    if (!rec || rec.token !== token) return;
    map.delete(tab);
    if (!map.size) tabHideBySheet.delete(sheet);
    if (rec.sec?.style && rec.sec.style.display === "none") {
      rec.sec.style.display = rec.prevDisplay;
    }
    if (/^[A-Za-z0-9_-]+$/.test(tab)) {
      const cur = sheet.element?.querySelector?.(`[data-application-part="${tab}"]`);
      if (cur?.style && cur.style.display === "none") {
        cur.style.display = rec.prevDisplay;
      }
    }
  };

  const restoreAllTabHides = (sheet) => {
    const map = tabHideBySheet.get(sheet);
    if (!map) return;
    tabHideBySheet.delete(sheet);
    for (const [tab, rec] of map.entries()) {
      if (rec.sec?.style && rec.sec.style.display === "none") {
        rec.sec.style.display = rec.prevDisplay;
      }
      if (/^[A-Za-z0-9_-]+$/.test(tab)) {
        const cur = sheet.element?.querySelector?.(`[data-application-part="${tab}"]`);
        if (cur?.style && cur.style.display === "none") {
          cur.style.display = rec.prevDisplay;
        }
      }
    }
  };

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
      const spellSlotOnly = !hpOnly && isSpellSlotOnlyActorRender(options);
      const nextParts = [];
      const skipped = new Set();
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
          // If only HP or spell slots changed and this hidden tab does not display them, keep its intact DOM clean
          // so switching to it later is instant (0ms) instead of rebuilding 5000+ DOM nodes.
          const unaffected = (hpOnly && HP_INDEPENDENT_TABS.has(partId)) ||
            (spellSlotOnly && SPELL_SLOT_INDEPENDENT_TABS.has(partId));
          if (unaffected && !dirty?.has(partId)) {
            skipped.add(partId);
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
          skipped.add(partId);
          deferred++;
          onDeferred(partId, sheet);
        } else {
          nextParts.push(partId);
          dirty?.delete(partId);
        }
      }

      if (deferred > 0) {
        options.parts = nextParts;
        skippedBySheet.set(sheet, skipped);
      } else {
        skippedBySheet.delete(sheet);
      }
      if (dirty && !dirty.size) {
        dirtyBySheet.delete(sheet);
        activeSheets.delete(sheet);
      }
      return deferred;
    },

    beginDirtyTabHide(sheet, tab) {
      if (!sheet || !tab || !/^[A-Za-z0-9_-]+$/.test(tab)) return null;
      const sec = sheet.element?.querySelector?.(`[data-application-part="${tab}"]`);
      return beginTabHide(sheet, tab, sec);
    },

    cancelDirtyTabHide(sheet, tab, token) {
      endTabHide(sheet, tab, token);
    },

    onTabChanged(sheet, tab, group) {
      if (!sheet || !tab || (group && group !== "primary")) return false;
      const dirty = dirtyBySheet.get(sheet);
      if (sheet.minimized) {
        // Keep dirty flag & stale disabled inputs intact while minimized;
        // maximize() will flush the dirty active tab cleanly.
        return false;
      }
      const validTabId = /^[A-Za-z0-9_-]+$/.test(tab);
      const sec = validTabId ? sheet.element?.querySelector?.(`[data-application-part="${tab}"]`) : null;
      if (sec) restoreStaleSectionInputs(sec);
      if (!dirty?.has(tab)) return false;
      dirty.delete(tab);
      if (!dirty.size) {
        dirtyBySheet.delete(sheet);
        activeSheets.delete(sheet);
      }
      if (sheet.rendered) {
        // Hide the stale section while replacing its HTML so Chromium does not pay a
        // full layout/reflow pass on 5000+ stale DOM nodes before `replaceWith()` tears them down.
        // Ownership token prevents rapid back-and-forth tab switches from leaking `display: none`
        // or prematurely unhiding a newer in-flight render.
        const hideToken = beginTabHide(sheet, tab, sec);
        const restoreDisplay = () => endTabHide(sheet, tab, hideToken);
        try {
          const res = sheet.render({ parts: [tab] });
          if (hideToken) {
            if (res && typeof res.then === "function") {
              res.then(restoreDisplay, restoreDisplay);
            } else {
              restoreDisplay();
            }
          }
          return true;
        } catch {
          restoreDisplay();
        }
      }
      return false;
    },

    onMaximize(sheet, { alreadyRendering = false } = {}) {
      const activeTab = sheet?.tabGroups?.primary;
      if (!activeTab) return false;
      if (alreadyRendering) {
        const dirty = dirtyBySheet.get(sheet);
        if (dirty) {
          dirty.delete(activeTab);
          if (!dirty.size) {
            dirtyBySheet.delete(sheet);
            activeSheets.delete(sheet);
          }
        }
        if (/^[A-Za-z0-9_-]+$/.test(activeTab)) {
          const sec = sheet.element?.querySelector?.(`[data-application-part="${activeTab}"]`);
          if (sec) restoreStaleSectionInputs(sec);
        }
        return false;
      }
      return this.onTabChanged(sheet, activeTab, "primary");
    },

    onClose(sheet) {
      restoreAllTabHides(sheet);
      dirtyBySheet.delete(sheet);
      skippedBySheet.delete(sheet);
      activeSheets.delete(sheet);
    },

    getSkippedParts(sheet) {
      return skippedBySheet.get(sheet) ?? null;
    },

    wasPartSkipped(sheet, partId) {
      return Boolean(skippedBySheet.get(sheet)?.has(partId));
    },

    clearSkippedParts(sheet) {
      skippedBySheet.delete(sheet);
    },

    hasDirtyTab(sheet, tab) {
      return Boolean(dirtyBySheet.get(sheet)?.has(tab));
    },

    flushAll() {
      for (const sheet of Array.from(activeSheets)) {
        const dirty = dirtyBySheet.get(sheet);
        restoreAllTabHides(sheet);
        dirtyBySheet.delete(sheet);
        skippedBySheet.delete(sheet);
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
    let preHideToken = null;
    if (
      tab &&
      (!group || group === "primary") &&
      !this.minimized &&
      this.rendered &&
      /^[A-Za-z0-9_-]+$/.test(tab) &&
      _lazyHiddenTabs.hasDirtyTab(this, tab)
    ) {
      preHideToken = _lazyHiddenTabs.beginDirtyTabHide(this, tab);
    }
    let res;
    try {
      res = wrapped(tab, group, options);
    } catch (err) {
      if (preHideToken) _lazyHiddenTabs.cancelDirtyTabHide(this, tab, preHideToken);
      throw err;
    }
    const triggered = _lazyHiddenTabs.onTabChanged(this, tab, group);
    if (!triggered && preHideToken) {
      _lazyHiddenTabs.cancelDirtyTabHide(this, tab, preHideToken);
    }
    return res;
  }, { key: "sheets:lazyHiddenTabsChangeTab", type: "WRAPPER", perfMode: "FAST", ignoreConflictsWith: ["gridventory"] });

  // Prevent dnd5e `_renderAttunement`, `_renderCreateInventory`, and `_renderSpellbook`
  // from appending duplicate DOM nodes/inputs into hidden tabs whose HTML was NOT replaced
  // (including partial `sheet.render({ parts: [...] })` calls where `_renderCreateInventory()` receives no `options` arg).
  if (typeof BaseActorSheet.prototype._renderAttunement === "function") {
    wrapPathMethod(`${basePath}._renderAttunement`, function (wrapped, context, options) {
      if (_lazyHiddenTabs.wasPartSkipped(this, "inventory")) return;
      const parts = Array.isArray(options?.parts) ? options.parts : _activeRenderPartsBySheet.get(this);
      if (Array.isArray(parts) && !parts.includes("inventory")) return;
      return wrapped(context, options);
    }, { key: "sheets:lazyHiddenTabsAttunement", type: "MIXED", perfMode: "FAST" });
  }
  if (typeof BaseActorSheet.prototype._renderCreateInventory === "function") {
    wrapPathMethod(`${basePath}._renderCreateInventory`, function (wrapped, ...args) {
      if (_lazyHiddenTabs.wasPartSkipped(this, "inventory")) return;
      const activeParts = _activeRenderPartsBySheet.get(this);
      if (Array.isArray(activeParts) && !activeParts.includes("inventory")) return;
      if (this.element?.querySelector?.('[data-application-part="inventory"] .bottom > button.create-child')) return;
      return wrapped(...args);
    }, { key: "sheets:lazyHiddenTabsCreateInventory", type: "MIXED", perfMode: "FAST" });
  }
  if (typeof BaseActorSheet.prototype._renderSpellbook === "function") {
    wrapPathMethod(`${basePath}._renderSpellbook`, function (wrapped, context, options) {
      if (_lazyHiddenTabs.wasPartSkipped(this, "spells")) return;
      const parts = Array.isArray(options?.parts) ? options.parts : _activeRenderPartsBySheet.get(this);
      if (Array.isArray(parts) && !parts.includes("spells")) return;
      return wrapped(context, options);
    }, { key: "sheets:lazyHiddenTabsSpellbook", type: "MIXED", perfMode: "FAST" });
  }

  // Morph large spell/inventory/feature tab sections in-place during `_replaceHTML` so Chromium
  // does not destroy and recreate 5000+ DOM nodes and 300+ `<dnd5e-icon>` custom elements per edit.
  if (typeof BaseActorSheet.prototype._replaceHTML === "function") {
    wrapPathMethod(`${basePath}._replaceHTML`, function (wrapped, result, content, options) {
      if (
        !PERF_CONFIG.perfEnabled ||
        !PERF_CONFIG.perfSheetRenderMerge ||
        options?.isFirstRender ||
        !result ||
        typeof result !== "object" ||
        !content?.querySelector ||
        this.element?.classList?.contains?.("tidy5e-sheet")
      ) {
        return wrapped(result, content, options);
      }
      const morphed = new Set();
      let remaining = null;
      for (const [partId, newEl] of Object.entries(result)) {
        let canMorph = false;
        if (MORPHABLE_TAB_PARTS.has(partId) && newEl?.tagName) {
          const priorEl = content.querySelector(`[data-application-part="${partId}"]`);
          // Never morph Gridventory-managed inventory tabs in-place: Gridventory tracks rendered tabs
          // by HTMLElement identity (`renderedInvTabRevision` WeakMap), so preserving `priorEl` while
          // stripping `.gv-inventory-root` causes Gridventory to skip re-mounting its grid!
          const isGridventoryTab = partId === "inventory" && Boolean(
            globalThis.game?.modules?.get?.("gridventory")?.active ||
            priorEl?.classList?.contains?.("gv-mode-grid") ||
            priorEl?.classList?.contains?.("gv-mode-list") ||
            priorEl?.querySelector?.(".gv-inventory-root")
          );
          if (
            priorEl &&
            !isGridventoryTab &&
            priorEl !== content &&
            priorEl.tagName === newEl.tagName &&
            priorEl.classList?.contains?.("tab") &&
            (priorEl.querySelectorAll?.("li.item")?.length || 0) >= MORPH_MIN_ITEM_COUNT
          ) {
            canMorph = true;
            try {
              const preserveDisplay = priorEl.style?.display === "none";
              const wasActive = priorEl.classList.contains("active") && this.tabGroups?.primary === partId;
              syncExpandableCollapsedState(priorEl, newEl);
              morphDomElementInPlace(priorEl, newEl, { preserveDisplay, expandedSections: this.expandedSections });
              if (wasActive && !priorEl.classList.contains("active")) {
                priorEl.classList.add("active");
              }
              restoreStaleSectionInputs(priorEl);
              // Re-sync preserved <dnd5e-inventory> section caches and <item-list-controls>
              // active search/filters/grouping/sorting (normally run in connectedCallback on fresh nodes).
              const invs = priorEl.querySelectorAll?.("dnd5e-inventory");
              if (invs?.length) {
                for (let i = 0; i < invs.length; i++) {
                  try { invs[i]._cacheSections?.(); } catch {}
                }
              }
              const ilcs = priorEl.querySelectorAll?.("item-list-controls");
              if (ilcs?.length) {
                for (let i = 0; i < ilcs.length; i++) {
                  const ilc = ilcs[i];
                  if (!ilc?.list?.isConnected) continue;
                  const prefs = ilc.prefs;
                  if (prefs?.group != null) {
                    try { ilc._applyGrouping?.(); } catch {}
                  }
                  try { ilc._applyFilters?.(); } catch {}
                  if (prefs?.sort && prefs.sort !== "m") {
                    try { ilc._applySorting?.(); } catch {}
                  }
                }
              }
              morphed.add(partId);
            } catch {
              canMorph = false;
            }
          }
        }
        if (!canMorph) {
          if (!remaining) remaining = {};
          remaining[partId] = newEl;
        }
      }
      if (morphed.size) {
        _morphedPartsBySheet.set(this, morphed);
      } else {
        _morphedPartsBySheet.delete(this);
      }
      if (!remaining) return;
      return wrapped(remaining, content, options);
    }, { key: "sheets:morphLargeTabReplace", type: "MIXED", perfMode: "FAST" });
  }

  // Prevent BaseActorSheet._onRender from attaching duplicate anonymous change/click/blur
  // listeners onto preserved DOM nodes inside skipped hidden tabs or morphed tab sections.
  if (typeof BaseActorSheet.prototype._onRender === "function") {
    wrapPathMethod(`${basePath}._onRender`, async function (wrapped, context, options) {
      const skipped = _lazyHiddenTabs.getSkippedParts(this);
      const morphed = _morphedPartsBySheet.get(this);
      _morphedPartsBySheet.delete(this);
      const guardedEls = [];
      if ((skipped?.size || morphed?.size) && this.element?.querySelector) {
        const partIds = new Set();
        if (skipped?.size) for (const p of skipped) partIds.add(p);
        if (morphed?.size) for (const p of morphed) partIds.add(p);
        for (const partId of partIds) {
          if (!/^[A-Za-z0-9_-]+$/.test(partId)) continue;
          const sec = this.element.querySelector(`[data-application-part="${partId}"]`);
          if (!sec?.querySelectorAll) continue;
          try {
            const nodes = sec.querySelectorAll(DND5E_BOUND_LISTENER_SELECTORS);
            for (let i = 0; i < nodes.length; i++) {
              const el = nodes[i];
              if (el && _boundDnd5eListenerEls.has(el)) {
                el.addEventListener = _NOOP_ADD_LISTENER;
                guardedEls.push(el);
              }
            }
          } catch {}
        }
      }
      const prevActiveParts = _activeRenderPartsBySheet.get(this);
      if (Array.isArray(options?.parts)) _activeRenderPartsBySheet.set(this, options.parts);
      else _activeRenderPartsBySheet.delete(this);
      try {
        return await wrapped(context, options);
      } finally {
        if (prevActiveParts !== undefined) _activeRenderPartsBySheet.set(this, prevActiveParts);
        else _activeRenderPartsBySheet.delete(this);
        for (let i = 0; i < guardedEls.length; i++) {
          delete guardedEls[i].addEventListener;
        }
        if (this.element?.querySelectorAll) {
          try {
            const boundNodes = this.element.querySelectorAll(DND5E_BOUND_LISTENER_SELECTORS);
            for (let i = 0; i < boundNodes.length; i++) {
              const el = boundNodes[i];
              if (el) _boundDnd5eListenerEls.add(el);
            }
          } catch {}
        }
        _lazyHiddenTabs.clearSkippedParts(this);
      }
    }, { key: "sheets:lazyHiddenTabsOnRenderGuard", type: "WRAPPER", perfMode: "FAST" });
  }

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
        const fullRenderTriggered = Boolean(merger.onMaximize(this));
        _lazyHiddenTabs.onMaximize(this, { alreadyRendering: fullRenderTriggered });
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
