import { MODULE_ID } from "./utils.mjs";
import {
  PERF_CONFIG,
  perfStats,
  wrapPathMethod
} from "./perf-patcher.mjs";
import { hasResourceSensitiveEffects, hasResourceSensitiveItemFormulas } from "./perf-cpu.mjs";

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

export function collectSystemSheetTargets(root = globalThis) {
  const candidates = [...collectDnd5eAndTidySheetTargets(root)];
  const AppV2 = root?.foundry?.applications?.api?.ApplicationV2;
  const requireAppV2 = typeof AppV2 === "function";
  const coreBases = new Set([
    AppV2,
    root?.foundry?.applications?.api?.DocumentSheetV2,
    root?.foundry?.applications?.sheets?.ActorSheetV2,
    root?.foundry?.applications?.sheets?.ItemSheetV2,
    root?.foundry?.appv1?.api?.Application,
    root?.foundry?.appv1?.api?.FormApplication,
    root?.foundry?.appv1?.sheets?.ActorSheet,
    root?.foundry?.appv1?.sheets?.ItemSheet,
    root?.Application,
    root?.FormApplication,
    root?.ActorSheet,
    root?.ItemSheet
  ].filter((c) => typeof c === "function"));

  for (const [docName, cfg] of [["Actor", root?.CONFIG?.Actor], ["Item", root?.CONFIG?.Item]]) {
    const sheetClasses = cfg?.sheetClasses;
    if (!sheetClasses || typeof sheetClasses !== "object") continue;
    for (const [typeKey, typeMap] of Object.entries(sheetClasses)) {
      if (!typeMap || typeof typeMap !== "object") continue;
      for (const [sheetId, entry] of Object.entries(typeMap)) {
        const cls = entry?.cls;
        if (typeof cls !== "function" || coreBases.has(cls)) continue;
        // Skip AppV1 sheets whose synchronous `render(force, options)` contract is incompatible with AppV2 render merging
        if (requireAppV2 && !(cls.prototype instanceof AppV2)) continue;
        const path = `CONFIG.${docName}.sheetClasses[${JSON.stringify(typeKey)}][${JSON.stringify(sheetId)}].cls`;
        candidates.push({ path, cls });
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
      if (pending.createItem) {
        const opt = { renderContext: "createItem" };
        if (pending.renamedName !== undefined) opt.renderData = { name: pending.renamedName };
        if (pending.soft) opt.tidy = { soft: true };
        return [opt, {}];
      }
      if (pending.combatTurn) {
        return [{ renderContext: "updateCombat", renderData: pending.combatTurn, ...(pending.soft ? { tidy: { soft: true } } : {}) }, {}];
      }
      const opt = { renderContext: MERGED_CONTEXT };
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
          if (semantic?.createItem) {
            const opt = { renderContext: "createItem" };
            if (semantic.renamedName !== undefined) opt.renderData = { name: semantic.renamedName };
            sheet.render(opt);
          } else if (semantic?.combatTurn) {
            sheet.render({ renderContext: "updateCombat", renderData: semantic.combatTurn });
          } else if (semantic?.renamedName !== undefined) {
            sheet.render({ renderContext: MERGED_CONTEXT, renderData: { name: semantic.renamedName } });
          } else {
            sheet.render();
          }
          return true;
        } catch {}
      }
      return false;
    },

    getTouchedSheets() {
      return new Set(touched);
    },

    settleAll() {
      for (const sheet of Array.from(touched)) {
        const state = states.get(sheet);
        const pending = state?.pending ?? null;
        if (state) {
          state.pending = null;
          state.dirty = false;
          state.deferredSemantic = null;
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

const LAZY_FIRST_RENDER_TABS = new Set([
  "spells",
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

export function isSpellSlotValueOnlyActorRender(options) {
  if (!isSpellSlotOnlyActorRender(options)) return false;
  const spells = options.renderData.system.spells;
  for (const entry of Object.values(spells)) {
    const fields = Object.keys(entry);
    if (fields.length !== 1 || fields[0] !== "value") return false;
    if (typeof entry.value !== "number" || !Number.isFinite(entry.value)) return false;
  }
  return true;
}

function localizeSpellSlotPipLabel(n, filled, temp) {
  const i18n = globalThis.game?.i18n;
  if (!i18n) return "";
  if (temp) return i18n.localize("DND5E.SpellSlotTemporary");
  if (!filled) return i18n.localize("DND5E.SpellSlotExpended");
  const getPlural = globalThis.dnd5e?.utils?.getPluralLocalizationKey;
  let key = null;
  if (typeof getPlural === "function") {
    key = getPlural(n, (pr) => `DND5E.SpellSlotN.${pr}`, { type: "ordinal" });
  } else {
    try {
      const pr = new Intl.PluralRules(i18n.lang || "en", { type: "ordinal" }).select(n);
      const cand = `DND5E.SpellSlotN.${pr}`;
      key = i18n.has?.(cand) ? cand : "DND5E.SpellSlotN.other";
    } catch {
      key = "DND5E.SpellSlotN.other";
    }
  }
  return typeof i18n.format === "function" ? i18n.format(key, { n }) : i18n.localize(key);
}

/**
 * Update `.pips` buttons inside `[data-application-part="spells"]` in place when only
 * `system.spells.<slot>.value` changed in Play Mode, avoiding a 5000+ DOM node template rebuild.
 * Returns `true` only if every changed slot's `.pips` container was found and updated cleanly.
 */
export function syncSpellSlotPipsInPlace(sheet, changedSpells) {
  if (!sheet?.element || !sheet.actor || !changedSpells || typeof changedSpells !== "object") return false;
  if (sheet.isEditMode) return false;
  if (sheet.actor.statuses?.has?.("antimagic")) return false;
  const spellsSection = sheet.element.querySelector?.('[data-application-part="spells"]');
  if (!spellsSection) return false;
  // Bail out to vanilla render if the spells tab renders editable inputs (e.g. edit mode or custom sheet)
  if (spellsSection.querySelector?.('input[name^="system.spells."]')) return false;

  const slotKeys = Object.keys(changedSpells);
  if (!slotKeys.length) return false;
  const doc = spellsSection.ownerDocument ?? globalThis.document;
  const targets = [];
  for (let i = 0; i < slotKeys.length; i++) {
    const slotKey = slotKeys[i];
    if (!SPELL_SLOT_KEY_RE.test(slotKey)) return false;
    const slotData = sheet.actor.system?.spells?.[slotKey];
    if (!slotData || typeof slotData !== "object") return false;
    const pipsEl = spellsSection.querySelector?.(`.pips[data-prop="system.spells.${slotKey}.value"]`);
    if (!pipsEl) return false;
    const maxSlots = Number(slotData.override ?? slotData.max ?? 0) || 0;
    const value = Number(slotData.value ?? 0) || 0;
    const total = Math.max(0, Math.max(maxSlots, value));
    const existing = Array.from(pipsEl.querySelectorAll?.('button[data-action="togglePip"]') ?? pipsEl.children ?? []);
    // When a temporary-only slot level drops to 0/0 with no spells in its section, vanilla hides the section
    if (maxSlots === 0 && value === 0) {
      const sectionEl = pipsEl.closest?.(".items-section");
      if (sectionEl && !sectionEl.querySelector?.("li.item")) return false;
    }
    if (total > existing.length && !doc?.createElement) return false;
    targets.push({ pipsEl, maxSlots, value, total, existing });
  }

  for (let t = 0; t < targets.length; t++) {
    const { pipsEl, maxSlots, value, total, existing } = targets[t];
    for (let n = 1; n <= total; n++) {
      const filled = value >= n;
      const temp = n > maxSlots;
      const cls = temp ? "pip filled tmp" : (filled ? "pip filled" : "pip");
      const label = localizeSpellSlotPipLabel(n, filled, temp);
      let btn = existing[n - 1];
      if (!btn) {
        btn = doc.createElement("button");
        btn.type = "button";
        btn.insertAdjacentHTML("afterbegin", '<dnd5e-icon src="systems/dnd5e/icons/svg/spell-slot.svg"></dnd5e-icon>');
        pipsEl.append(btn);
      }
      if (btn.className !== cls) btn.className = cls;
      if (btn.ariaLabel !== label) btn.ariaLabel = label;
      const pressedStr = String(filled);
      if (btn.getAttribute?.("aria-pressed") !== pressedStr) {
        btn.ariaPressed = pressedStr;
        btn.setAttribute?.("aria-pressed", pressedStr);
      }
      if (btn.dataset) {
        btn.dataset.n = String(n);
        btn.dataset.tooltip = label;
        btn.dataset.action = "togglePip";
      }
    }
    for (let i = existing.length - 1; i >= total; i--) {
      existing[i].remove();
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

const DND5E_VEHICLE_INLINE_SELECTOR = '[data-action="toggleEditInline"] input[hidden]';

const _boundDnd5eListenerEls = new WeakSet();
const _boundVehicleInlineEls = new WeakSet();
const _boundInvNumEls = new WeakSet();
const _boundInvDeltaEls = new WeakSet();
const _boundInvAdjEls = new WeakSet();
const _boundInvActionEls = new WeakSet();
const _boundInvCtxEls = new WeakSet();
const _boundInvFocusEls = new WeakSet();
const _NOOP_ADD_LISTENER = () => {};

function markExistingInventoryListeners(root) {
  const invs = root?.querySelectorAll?.("dnd5e-inventory");
  if (!invs?.length) return null;
  const prevLists = new Map();
  for (let i = 0; i < invs.length; i++) {
    const inv = invs[i];
    prevLists.set(inv, inv.querySelector?.(".items-list") ?? null);
    for (const el of inv.querySelectorAll?.('input[type="number"]') ?? []) _boundInvNumEls.add(el);
    for (const el of inv.querySelectorAll?.('input[inputmode="numeric"]') ?? []) _boundInvDeltaEls.add(el);
    for (const el of inv.querySelectorAll?.(".adjustment-button") ?? []) _boundInvAdjEls.add(el);
    for (const el of inv.querySelectorAll?.(".item-action[data-action]") ?? []) _boundInvActionEls.add(el);
    for (const el of inv.querySelectorAll?.("[data-context-menu]") ?? []) _boundInvCtxEls.add(el);
    for (const el of inv.querySelectorAll?.("input") ?? []) _boundInvFocusEls.add(el);
  }
  return prevLists;
}

export function rebindMorphedInventoryListeners(root, prevLists = null) {
  const invs = root?.querySelectorAll?.("dnd5e-inventory");
  if (!invs?.length) return 0;
  const ContextMenu5e = globalThis.dnd5e?.applications?.ContextMenu5e;
  let bound = 0;
  for (let i = 0; i < invs.length; i++) {
    const inv = invs[i];
    if (inv.canUse === false) {
      for (const el of inv.querySelectorAll?.('[data-action="use"]') ?? []) {
        if (el.dataset) delete el.dataset.action;
        el.removeAttribute?.("data-action");
        el.closest?.(".rollable")?.classList?.remove?.("rollable");
      }
    }
    if (typeof inv._onChangeInput === "function") {
      for (const el of inv.querySelectorAll?.('input[type="number"]') ?? []) {
        if (_boundInvNumEls.has(el)) continue;
        _boundInvNumEls.add(el);
        el.addEventListener("change", inv._onChangeInput.bind(inv));
        bound++;
      }
    }
    if (typeof inv._onChangeInputDelta === "function") {
      for (const el of inv.querySelectorAll?.('input[inputmode="numeric"]') ?? []) {
        if (_boundInvDeltaEls.has(el)) continue;
        _boundInvDeltaEls.add(el);
        el.addEventListener("change", inv._onChangeInputDelta.bind(inv));
        bound++;
      }
    }
    if (typeof inv._onAdjustInput === "function") {
      for (const el of inv.querySelectorAll?.(".adjustment-button") ?? []) {
        if (_boundInvAdjEls.has(el)) continue;
        _boundInvAdjEls.add(el);
        el.addEventListener("click", inv._onAdjustInput.bind(inv));
        bound++;
      }
    }
    if (typeof inv._onAction === "function") {
      for (const el of inv.querySelectorAll?.(".item-action[data-action]") ?? []) {
        if (_boundInvActionEls.has(el)) continue;
        _boundInvActionEls.add(el);
        el.addEventListener("click", (event) => {
          if (event.currentTarget?.ariaDisabled === "true") return;
          void inv._onAction(event.currentTarget, event.currentTarget?.dataset?.action, { event });
        });
        bound++;
      }
    }
    if (typeof ContextMenu5e?.triggerEvent === "function") {
      for (const el of inv.querySelectorAll?.("[data-context-menu]") ?? []) {
        if (_boundInvCtxEls.has(el)) continue;
        _boundInvCtxEls.add(el);
        el.addEventListener("click", ContextMenu5e.triggerEvent);
        bound++;
      }
    }
    for (const el of inv.querySelectorAll?.("input") ?? []) {
      if (_boundInvFocusEls.has(el)) continue;
      _boundInvFocusEls.add(el);
      el.addEventListener("focus", () => el.select?.());
      bound++;
    }
    if (prevLists && typeof ContextMenu5e === "function" && typeof inv._onOpenContextMenu === "function") {
      const prevList = prevLists.get(inv);
      const curList = inv.querySelector?.(".items-list") ?? null;
      if (curList && curList !== prevList) {
        try {
          new ContextMenu5e(curList, ".activity-row[data-activity-id]", [], {
            onOpen: inv._onOpenContextMenu.bind(inv),
            jQuery: false
          });
          bound++;
        } catch {}
      }
    }
  }
  return bound;
}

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
  const firstRenderDeferredBySheet = new WeakMap();
  const tabHideBySheet = new WeakMap();
  const lastHpPositiveBySheet = new WeakMap();
  const activeSheets = new Set();

  const isGridventoryGridTab = (tab, sec) => Boolean(
    tab === "inventory" &&
    globalThis.game?.modules?.get?.("gridventory")?.active &&
    sec?.classList?.contains?.("gv-mode-grid")
  );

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

  const getInitialActiveTab = (sheet, tabIds) => {
    const cur = sheet?.tabGroups?.primary;
    if (typeof cur === "string" && tabIds.has(cur)) return cur;
    const rawTabs = sheet?.constructor?.TABS;
    if (Array.isArray(rawTabs)) {
      for (const t of rawTabs) {
        if (t?.initial && typeof t.tab === "string" && tabIds.has(t.tab)) return t.tab;
      }
      for (const t of rawTabs) {
        if (typeof t?.tab === "string" && tabIds.has(t.tab)) return t.tab;
      }
    } else if (rawTabs && typeof rawTabs === "object") {
      const primary = rawTabs.primary;
      if (typeof primary?.initial === "string" && tabIds.has(primary.initial)) return primary.initial;
      if (Array.isArray(primary?.tabs)) {
        for (const t of primary.tabs) {
          const id = typeof t?.id === "string" ? t.id : t?.tab;
          if (id && tabIds.has(id)) return id;
        }
      }
    }
    return null;
  };

  return {
    prepareFirstRenderDeferredParts(sheet, options, callerSpecifiedParts) {
      if (!sheet || !options) return null;
      firstRenderDeferredBySheet.delete(sheet);
      if (sheet.actor) {
        lastHpPositiveBySheet.set(sheet, (Number(sheet.actor?.system?.attributes?.hp?.value ?? 1) || 0) > 0);
      }
      if (!isEnabled() || !options.isFirstRender || callerSpecifiedParts || sheet.actor?.limited) {
        return null;
      }
      if (
        sheet.element?.classList?.contains?.("tidy5e-sheet") ||
        sheet.options?.classes?.includes?.("tidy5e-sheet")
      ) {
        return null;
      }
      if (!Array.isArray(options.parts) || options.parts.length < 2) return null;
      const tabIds = getTabPartIds(sheet);
      if (!tabIds) return null;
      const activeTab = getInitialActiveTab(sheet, tabIds);
      if (!activeTab || !tabIds.has(activeTab)) return null;
      const gridventoryActive = Boolean(globalThis.game?.modules?.get?.("gridventory")?.active);
      const partsCfg = sheet.constructor?.PARTS;
      const deferred = [];
      for (let i = 0; i < options.parts.length; i++) {
        const partId = options.parts[i];
        if (
          partId === activeTab ||
          !tabIds.has(partId) ||
          !LAZY_FIRST_RENDER_TABS.has(partId) ||
          !/^[A-Za-z0-9_-]+$/.test(partId) ||
          (gridventoryActive && partId === "inventory")
        ) {
          continue;
        }
        if (partsCfg && !partsCfg[partId]?.template) continue;
        deferred.push(partId);
      }
      if (!deferred.length) return null;
      firstRenderDeferredBySheet.set(sheet, deferred);
      return deferred;
    },

    consumeFirstRenderDeferredParts(sheet, options) {
      if (!sheet) return null;
      const deferred = firstRenderDeferredBySheet.get(sheet) ?? null;
      firstRenderDeferredBySheet.delete(sheet);
      if (!deferred || !options?.isFirstRender || !isEnabled()) return null;
      return deferred;
    },

    markFirstRenderDeferred(sheet, deferredParts) {
      if (!sheet || !Array.isArray(deferredParts) || !deferredParts.length) return;
      let dirty = dirtyBySheet.get(sheet);
      if (!dirty) {
        dirty = new Set();
        dirtyBySheet.set(sheet, dirty);
      }
      let skipped = skippedBySheet.get(sheet);
      if (!skipped) {
        skipped = new Set();
        skippedBySheet.set(sheet, skipped);
      }
      for (let i = 0; i < deferredParts.length; i++) {
        const partId = deferredParts[i];
        dirty.add(partId);
        skipped.add(partId);
        onDeferred(partId, sheet);
      }
      activeSheets.add(sheet);
    },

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
      const spellSlotValueOnly = spellSlotOnly && isSpellSlotValueOnlyActorRender(options);
      const hpPositive = (Number(sheet.actor?.system?.attributes?.hp?.value ?? 1) || 0) > 0;
      const prevHpPositive = lastHpPositiveBySheet.get(sheet);
      lastHpPositiveBySheet.set(sheet, hpPositive);
      const hpZeroTransition = hpOnly && (!hpPositive || prevHpPositive === false);
      const actorHasCondEffs = Boolean((hpOnly || spellSlotOnly) && hasResourceSensitiveEffects(sheet.actor));
      let actorHasResourceFormulaItems = false;
      if ((hpOnly || spellSlotOnly) && !actorHasCondEffs && typeof sheet.actor?.items?.[Symbol.iterator] === "function") {
        for (const item of sheet.actor.items) {
          if (hasResourceSensitiveItemFormulas(item)) {
            actorHasResourceFormulaItems = true;
            break;
          }
        }
      }
      const nextParts = [];
      const skipped = new Set();
      let deferred = 0;

      for (let i = 0; i < options.parts.length; i++) {
        const partId = options.parts[i];
        if (!tabIds.has(partId) || !/^[A-Za-z0-9_-]+$/.test(partId)) {
          nextParts.push(partId);
          dirty?.delete(partId);
          continue;
        }
        const section = sheet.element.querySelector?.(`[data-application-part="${partId}"]`);
        const isTabSection = Boolean(section && section.classList?.contains?.("tab"));
        const isActivePart = partId === activeTab || Boolean(section?.classList?.contains?.("active"));

        if (isTabSection) {
          const effectsBlocked = partId === "effects" && (actorHasCondEffs || hpZeroTransition);
          const unaffected = !actorHasCondEffs && !actorHasResourceFormulaItems && !effectsBlocked && (
            (hpOnly && HP_INDEPENDENT_TABS.has(partId) && (!isActivePart || (hpPositive && !hpZeroTransition))) ||
            (spellSlotOnly && SPELL_SLOT_INDEPENDENT_TABS.has(partId))
          );
          if (unaffected && !dirty?.has(partId)) {
            // Tab does not display HP / spell slots: keep its intact DOM clean whether hidden or active
            skipped.add(partId);
            deferred++;
            onDeferred(partId, sheet);
            continue;
          }
          if (
            partId === "spells" &&
            spellSlotValueOnly &&
            !actorHasCondEffs &&
            !actorHasResourceFormulaItems &&
            !dirty?.has("spells") &&
            syncSpellSlotPipsInPlace(sheet, options.renderData.system.spells)
          ) {
            // Updated `.pips` buttons directly in place; skip rebuilding 5000+ spell DOM nodes
            skipped.add(partId);
            deferred++;
            onDeferred(partId, sheet);
            continue;
          }
        }

        if (isTabSection && !isActivePart) {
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
      if (isGridventoryGridTab(tab, sec)) return null;
      return beginTabHide(sheet, tab, sec);
    },

    cancelDirtyTabHide(sheet, tab, token) {
      endTabHide(sheet, tab, token);
    },

    onTabChanged(sheet, tab, group, { fromMaximize = false } = {}) {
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
      // In Gridventory grid view, Gridventory's own `changeTab` handler synchronously renders the live grid;
      // firing a full native `sheet.render({ parts: ["inventory"] })` would replace the section and force a second grid build.
      // When called from `onMaximize`, `changeTab` did NOT run, so we must still trigger a render to refresh stale content.
      if (!fromMaximize && isGridventoryGridTab(tab, sec)) {
        return false;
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
      return this.onTabChanged(sheet, activeTab, "primary", { fromMaximize: true });
    },

    onClose(sheet) {
      restoreAllTabHides(sheet);
      dirtyBySheet.delete(sheet);
      skippedBySheet.delete(sheet);
      firstRenderDeferredBySheet.delete(sheet);
      lastHpPositiveBySheet.delete(sheet);
      _activeRenderPartsBySheet.delete(sheet);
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

    flushAll(skipRenderSheets = null) {
      for (const sheet of Array.from(activeSheets)) {
        const dirty = dirtyBySheet.get(sheet);
        restoreAllTabHides(sheet);
        dirtyBySheet.delete(sheet);
        skippedBySheet.delete(sheet);
        firstRenderDeferredBySheet.delete(sheet);
        activeSheets.delete(sheet);
        if (!dirty?.size || !sheet.rendered) continue;
        for (const tabId of dirty) {
          const sec = sheet.element?.querySelector?.(`[data-application-part="${tabId}"]`);
          if (sec) restoreStaleSectionInputs(sec);
        }
        if (skipRenderSheets?.has?.(sheet)) continue;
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
    _lazyHiddenTabs.clearSkippedParts(this);
    _activeRenderPartsBySheet.delete(this);
    const callerSpecifiedParts = Array.isArray(options?.parts) && options.parts.length > 0;
    const res = await wrapped(options);
    if (!options?.isFirstRender && (options?.window?.detach || options?.window?.attach)) {
      return res;
    }
    if (options?.isFirstRender) {
      _lazyHiddenTabs.prepareFirstRenderDeferredParts(this, options, callerSpecifiedParts);
    } else {
      _lazyHiddenTabs.filterRenderParts(this, options, callerSpecifiedParts);
    }
    if (Array.isArray(options?.parts)) _activeRenderPartsBySheet.set(this, options.parts);
    return res;
  }, { key: "sheets:lazyHiddenTabsOptions", type: "WRAPPER", perfMode: "FAST" });

  if (typeof BaseActorSheet.prototype._renderHTML === "function") {
    wrapPathMethod(`${basePath}._renderHTML`, async function (wrapped, context, options) {
      const deferred = _lazyHiddenTabs.consumeFirstRenderDeferredParts(this, options);
      if (!deferred?.length || !Array.isArray(options?.parts) || !globalThis.document?.createElement) {
        return wrapped(context, options);
      }
      const deferredSet = new Set(deferred);
      const origParts = options.parts;
      const renderParts = origParts.filter((p) => !deferredSet.has(p));
      options.parts = renderParts;
      _activeRenderPartsBySheet.set(this, renderParts);
      let result;
      try {
        result = await wrapped(context, options);
      } catch (err) {
        options.parts = origParts;
        _activeRenderPartsBySheet.set(this, origParts);
        throw err;
      }
      if (!result || typeof result !== "object") {
        options.parts = origParts;
        _activeRenderPartsBySheet.set(this, origParts);
        return result;
      }
      const doc = this.element?.ownerDocument ?? globalThis.document;
      const ordered = {};
      for (let i = 0; i < origParts.length; i++) {
        const partId = origParts[i];
        if (deferredSet.has(partId) && !result[partId]) {
          const sec = doc.createElement("section");
          sec.className = "tab";
          sec.dataset.applicationPart = partId;
          sec.dataset.tab = partId;
          sec.dataset.group = "primary";
          ordered[partId] = sec;
        } else if (partId in result) {
          ordered[partId] = result[partId];
        }
      }
      for (const [k, v] of Object.entries(result)) {
        if (!(k in ordered)) ordered[k] = v;
      }
      _lazyHiddenTabs.markFirstRenderDeferred(this, deferred);
      return ordered;
    }, { key: "sheets:lazyFirstRenderHiddenTabs", type: "WRAPPER", perfMode: "FAST" });
  }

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
      if (_lazyHiddenTabs.wasPartSkipped(this, "inventory") || _lazyHiddenTabs.hasDirtyTab(this, "inventory")) return;
      const parts = Array.isArray(options?.parts) ? options.parts : _activeRenderPartsBySheet.get(this);
      if (Array.isArray(parts) && !parts.includes("inventory")) return;
      return wrapped(context, options);
    }, { key: "sheets:lazyHiddenTabsAttunement", type: "MIXED", perfMode: "FAST" });
  }
  if (typeof BaseActorSheet.prototype._renderCreateInventory === "function") {
    wrapPathMethod(`${basePath}._renderCreateInventory`, function (wrapped, ...args) {
      if (_lazyHiddenTabs.wasPartSkipped(this, "inventory") || _lazyHiddenTabs.hasDirtyTab(this, "inventory")) return;
      const activeParts = _activeRenderPartsBySheet.get(this);
      if (Array.isArray(activeParts) && !activeParts.includes("inventory")) return;
      if (this.element?.querySelector?.('[data-application-part="inventory"] .bottom > button.create-child')) return;
      return wrapped(...args);
    }, { key: "sheets:lazyHiddenTabsCreateInventory", type: "MIXED", perfMode: "FAST" });
  }
  if (typeof BaseActorSheet.prototype._renderSpellbook === "function") {
    wrapPathMethod(`${basePath}._renderSpellbook`, function (wrapped, context, options) {
      if (_lazyHiddenTabs.wasPartSkipped(this, "spells") || _lazyHiddenTabs.hasDirtyTab(this, "spells")) return;
      const parts = Array.isArray(options?.parts) ? options.parts : _activeRenderPartsBySheet.get(this);
      if (Array.isArray(parts) && !parts.includes("spells")) return;
      return wrapped(context, options);
    }, { key: "sheets:lazyHiddenTabsSpellbook", type: "MIXED", perfMode: "FAST" });
  }

  // Preserve vanilla ContextMenu5e bindings registered in CharacterActorSheet._onFirstRender
  // and VehicleActorSheet._onFirstRender when `features`/`inventory` are deferred on first open.
  // Injecting a minimal hidden stub only during `_onFirstRender` lets vanilla dnd5e bind the
  // exact native ContextMenu5e instances (favorites, pills-lg, facility, containers, station)
  // and removes the stubs before `renderActorSheetV2` hooks (e.g. Gridventory) run.
  const withDeferredInventoryStubs = async (sheet, tabIds, run) => {
    const stubs = [];
    const doc = sheet?.element?.ownerDocument ?? globalThis.document;
    const invTag = sheet?.options?.elements?.inventory || "dnd5e-inventory";
    if (sheet?.element?.querySelector && doc?.createElement) {
      for (let i = 0; i < tabIds.length; i++) {
        const tabId = tabIds[i];
        if (!_lazyHiddenTabs.hasDirtyTab(sheet, tabId)) continue;
        const sec = sheet.element.querySelector(`[data-tab="${tabId}"]`);
        if (!sec || sec.querySelector?.(invTag) || sec.querySelector?.(".inventory-element")) continue;
        const stub = doc.createElement(invTag);
        stub.className = "inventory-element";
        stub.hidden = true;
        const listStub = doc.createElement("div");
        listStub.className = "items-list";
        stub.appendChild(listStub);
        sec.appendChild(stub);
        stubs.push(stub);
      }
    }
    try {
      return await run();
    } finally {
      for (let i = 0; i < stubs.length; i++) {
        try { stubs[i].remove(); } catch {}
      }
    }
  };

  const CharActorSheet = globalThis.dnd5e?.applications?.actor?.CharacterActorSheet;
  if (typeof CharActorSheet?.prototype?._onFirstRender === "function") {
    wrapPathMethod("dnd5e.applications.actor.CharacterActorSheet.prototype._onFirstRender", function (wrapped, context, options) {
      return withDeferredInventoryStubs(this, ["features", "inventory"], () => wrapped(context, options));
    }, { key: "sheets:lazyFirstRenderCharContextMenus", type: "WRAPPER", perfMode: "FAST" });
  }

  const VehActorSheet = globalThis.dnd5e?.applications?.actor?.VehicleActorSheet;
  if (typeof VehActorSheet?.prototype?._onFirstRender === "function") {
    wrapPathMethod("dnd5e.applications.actor.VehicleActorSheet.prototype._onFirstRender", function (wrapped, context, options) {
      return withDeferredInventoryStubs(this, ["inventory"], () => wrapped(context, options));
    }, { key: "sheets:lazyFirstRenderVehicleContextMenus", type: "WRAPPER", perfMode: "FAST" });
  }

  const GroupActorSheet = globalThis.dnd5e?.applications?.actor?.GroupActorSheet;
  if (typeof GroupActorSheet?.prototype?._renderInventoryToggle === "function") {
    wrapPathMethod("dnd5e.applications.actor.GroupActorSheet.prototype._renderInventoryToggle", function (wrapped, ...args) {
      const groupInventory = this.inventorySource === this.actor;
      if (_lazyHiddenTabs.wasPartSkipped(this, "inventory") || _lazyHiddenTabs.hasDirtyTab(this, "inventory")) {
        this.element?.classList?.toggle?.("vehicle-inventory", !groupInventory);
        return;
      }
      const activeParts = _activeRenderPartsBySheet.get(this);
      if (Array.isArray(activeParts) && !activeParts.includes("inventory")) {
        this.element?.classList?.toggle?.("vehicle-inventory", !groupInventory);
        return;
      }
      if (this.element?.querySelector?.(".inventory-element .currency > .split-button")) {
        this.element?.classList?.toggle?.("vehicle-inventory", !groupInventory);
        return;
      }
      return wrapped(...args);
    }, { key: "sheets:lazyHiddenTabsGroupInvToggle", type: "MIXED", perfMode: "FAST" });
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
              const prevInvLists = markExistingInventoryListeners(priorEl);
              syncExpandableCollapsedState(priorEl, newEl);
              morphDomElementInPlace(priorEl, newEl, { preserveDisplay, expandedSections: this.expandedSections });
              if (wasActive && !priorEl.classList.contains("active")) {
                priorEl.classList.add("active");
              }
              restoreStaleSectionInputs(priorEl);
              // Re-bind InventoryElement direct listeners onto newly inserted rows/controls (Edit Mode, new items),
              // re-apply ItemListControls grouping/filtering/sorting FIRST (unconditionally, matching connectedCallback
              // defaults for origin grouping on Features and alphabetical sorting on Spells), then refresh section caches
              // and responsive `.hidden-width` columns on preserved <dnd5e-inventory> custom elements.
              rebindMorphedInventoryListeners(priorEl, prevInvLists);
              const ilcs = priorEl.querySelectorAll?.("item-list-controls");
              if (ilcs?.length) {
                const doc = priorEl.ownerDocument ?? globalThis.document;
                for (let i = 0; i < ilcs.length; i++) {
                  const ilc = ilcs[i];
                  if (ilc?.list && !ilc.list.isConnected && doc?.createElement && typeof ilc.replaceWith === "function") {
                    const fresh = doc.createElement("item-list-controls");
                    const attrs = ilc.attributes;
                    if (attrs?.length) {
                      for (let a = 0; a < attrs.length; a++) {
                        fresh.setAttribute(attrs[a].name, attrs[a].value);
                      }
                    }
                    try { ilc.replaceWith(fresh); } catch {}
                    continue;
                  }
                  if (!ilc?.list?.isConnected) continue;
                  if (typeof ilc._applyGrouping === "function") {
                    // dnd5e ItemListControlsElement#_applyGrouping invokes _cacheSections, _applyFilters, and _applySorting
                    try { ilc._applyGrouping(); } catch {}
                  } else {
                    try { ilc._applyFilters?.(); } catch {}
                    try { ilc._applySorting?.(); } catch {}
                  }
                }
              }
              const invs = priorEl.querySelectorAll?.("dnd5e-inventory");
              if (invs?.length) {
                for (let i = 0; i < invs.length; i++) {
                  try {
                    invs[i]._cacheSections?.();
                    if (typeof invs[i]._onResize === "function") {
                      const inlineSize = invs[i].getBoundingClientRect?.().width;
                      if (Number.isFinite(inlineSize) && inlineSize > 0) {
                        invs[i]._onResize([{ borderBoxSize: [{ inlineSize }] }]);
                      }
                    }
                  } catch {}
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
  // listeners onto ANY preserved DOM nodes across skipped tabs, morphed tabs, or partial `options.parts` renders.
  // Newly replaced DOM elements are never in `_boundDnd5eListenerEls`, so querying `this.element` catches
  // preserved nodes in sidebar/header/details/other tabs as well as skipped/morphed tabs.
  if (typeof BaseActorSheet.prototype._onRender === "function") {
    wrapPathMethod(`${basePath}._onRender`, async function (wrapped, context, options) {
      _morphedPartsBySheet.delete(this);
      const guardedEls = [];
      if (this.isEditable && this.element?.querySelectorAll) {
        try {
          const nodes = this.element.querySelectorAll(DND5E_BOUND_LISTENER_SELECTORS);
          for (let i = 0; i < nodes.length; i++) {
            const el = nodes[i];
            if (el && _boundDnd5eListenerEls.has(el)) {
              const hadOwn = Object.prototype.hasOwnProperty.call(el, "addEventListener");
              const prevOwn = el.addEventListener;
              el.addEventListener = _NOOP_ADD_LISTENER;
              guardedEls.push({ el, hadOwn, prevOwn });
            }
          }
        } catch {}
      }
      if (Array.isArray(options?.parts)) _activeRenderPartsBySheet.set(this, options.parts);
      try {
        return await wrapped(context, options);
      } finally {
        for (let i = 0; i < guardedEls.length; i++) {
          const g = guardedEls[i];
          if (g.hadOwn) g.el.addEventListener = g.prevOwn;
          else delete g.el.addEventListener;
        }
        if (this.isEditable && this.element?.querySelectorAll) {
          try {
            const boundNodes = this.element.querySelectorAll(DND5E_BOUND_LISTENER_SELECTORS);
            for (let i = 0; i < boundNodes.length; i++) {
              const el = boundNodes[i];
              if (el) _boundDnd5eListenerEls.add(el);
            }
          } catch {}
        }
      }
    }, { key: "sheets:lazyHiddenTabsOnRenderGuard", type: "WRAPPER", perfMode: "FAST" });
  }

  // VehicleActorSheet._onRender unconditionally binds blur on `[data-action="toggleEditInline"] input[hidden]`
  // (living in non-tab `sidebar`/`stations` parts) AFTER `await super._onRender()`. Guard preserved nodes
  // using a dedicated WeakSet and suppress only `"blur"` so `super._onRender()` can still bind editable listeners
  // if permissions transition from OBSERVER -> OWNER, and preserve outer/inner `addEventListener` overrides.
  const VehSheet = globalThis.dnd5e?.applications?.actor?.VehicleActorSheet;
  if (typeof VehSheet?.prototype?._onRender === "function") {
    wrapPathMethod("dnd5e.applications.actor.VehicleActorSheet.prototype._onRender", async function (wrapped, context, options) {
      const guarded = [];
      if (this.element?.querySelectorAll) {
        try {
          const nodes = this.element.querySelectorAll(DND5E_VEHICLE_INLINE_SELECTOR);
          for (let i = 0; i < nodes.length; i++) {
            const el = nodes[i];
            if (el && _boundVehicleInlineEls.has(el)) {
              const hadOwn = Object.prototype.hasOwnProperty.call(el, "addEventListener");
              const prevOwn = el.addEventListener;
              const origAdd = typeof prevOwn === "function" ? prevOwn : null;
              el.addEventListener = function (type, ...rest) {
                if (type === "blur") return;
                return origAdd?.call(this, type, ...rest);
              };
              guarded.push({ el, hadOwn, prevOwn });
            }
          }
        } catch {}
      }
      try {
        return await wrapped(context, options);
      } finally {
        for (let i = 0; i < guarded.length; i++) {
          const g = guarded[i];
          if (g.hadOwn) g.el.addEventListener = g.prevOwn;
          else delete g.el.addEventListener;
        }
        if (this.element?.querySelectorAll) {
          try {
            const boundNodes = this.element.querySelectorAll(DND5E_VEHICLE_INLINE_SELECTOR);
            for (let i = 0; i < boundNodes.length; i++) {
              const el = boundNodes[i];
              if (el) _boundVehicleInlineEls.add(el);
            }
          } catch {}
        }
      }
    }, { key: "sheets:lazyHiddenTabsVehicleOnRenderGuard", type: "WRAPPER", perfMode: "FAST" });
  }

  if (okOpts && okTab) _lazyTabsPatched = true;
  return _lazyTabsPatched;
}

export function _resetLazyHiddenTabsForTests() {
  _lazyTabsPatched = false;
  _lazyHiddenTabs.flushAll();
}

export function reorderListChildrenMinimal(ol, desired) {
  if (!ol || !desired?.length) return 0;
  // Deduplicate keeping last occurrence to match sequential `ol.append(el)` semantics
  const finalOrder = [];
  const seen = new Set();
  for (let i = desired.length - 1; i >= 0; i--) {
    const el = desired[i];
    if (!el || seen.has(el)) continue;
    seen.add(el);
    finalOrder.push(el);
  }
  finalOrder.reverse();

  const curChildren = ol.children;
  if (curChildren && curChildren.length === finalOrder.length) {
    let identical = true;
    for (let i = 0; i < finalOrder.length; i++) {
      if (curChildren[i] !== finalOrder[i]) {
        identical = false;
        break;
      }
    }
    if (identical) return 0;
  }

  const canMoveBefore = typeof ol.moveBefore === "function" && ol.isConnected;
  const olRoot = canMoveBefore ? ol.getRootNode?.() : null;
  let moves = 0;

  // If the list contains any foreign child not in `finalOrder` (even when lengths match),
  // preserve exact `ol.append(el)` semantics by moving each item to the end in target order.
  let hasForeign = false;
  if (curChildren) {
    if (curChildren.length !== finalOrder.length) {
      hasForeign = true;
    } else {
      for (let i = 0; i < curChildren.length; i++) {
        if (!seen.has(curChildren[i])) {
          hasForeign = true;
          break;
        }
      }
    }
  }
  if (hasForeign) {
    for (let i = 0; i < finalOrder.length; i++) {
      const el = finalOrder[i];
      if (canMoveBefore && el.isConnected && el.getRootNode?.() === olRoot) {
        try {
          ol.moveBefore(el, null);
          moves++;
          continue;
        } catch {}
      }
      ol.insertBefore(el, null);
      moves++;
    }
    return moves;
  }

  let cursor = ol.firstElementChild ?? null;
  for (let i = 0; i < finalOrder.length; i++) {
    const el = finalOrder[i];
    if (el === cursor) {
      cursor = cursor.nextElementSibling ?? null;
      continue;
    }
    if (canMoveBefore && el.isConnected && el.getRootNode?.() === olRoot) {
      try {
        ol.moveBefore(el, cursor);
        moves++;
        continue;
      } catch {}
    }
    ol.insertBefore(el, cursor);
    moves++;
  }
  return moves;
}

let _ilcPatched = false;

export function patchItemListControlsMoveBefore() {
  if (_ilcPatched) return true;
  const IlcCls = globalThis.dnd5e?.applications?.components?.ItemListControlsElement;
  if (
    typeof IlcCls?.prototype?._applyGrouping !== "function" ||
    typeof IlcCls?.prototype?._applySorting !== "function"
  ) {
    return false;
  }

  const basePath = "dnd5e.applications.components.ItemListControlsElement.prototype";

  // In `_applyGrouping`, skip no-op `sections[group].append(item)` when the item is already
  // inside that target section, and use atomic `moveBefore` when moving across sections so
  // `<dnd5e-icon>` custom elements do not re-fire `connectedCallback` (4x redundant SVG clones).
  const okGroup = wrapPathMethod(`${basePath}._applyGrouping`, function (wrapped, ...args) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfSheetRenderMerge || !this?.list?.querySelectorAll) {
      return wrapped(...args);
    }
    const lists = this.list.querySelectorAll(".item-list");
    if (!lists?.length) return wrapped(...args);
    const patched = [];
    for (let i = 0; i < lists.length; i++) {
      const ol = lists[i];
      if (!ol || Object.prototype.hasOwnProperty.call(ol, "append")) continue;
      const origAppend = ol.append;
      if (typeof origAppend !== "function") continue;
      patched.push(ol);
      ol.append = function (...nodes) {
        if (nodes.length === 1) {
          const item = nodes[0];
          if (item && item.nodeType === 1) {
            if (item.parentElement === ol) return;
            if (
              typeof ol.moveBefore === "function" &&
              ol.isConnected &&
              item.isConnected &&
              item.getRootNode?.() === ol.getRootNode?.()
            ) {
              try {
                ol.moveBefore(item, null);
                return;
              } catch {}
            }
          }
        }
        return origAppend.apply(ol, nodes);
      };
    }
    try {
      return wrapped(...args);
    } finally {
      for (let i = 0; i < patched.length; i++) {
        delete patched[i].append;
      }
    }
  }, { key: "sheets:itemListControlsGroupingMoveBefore", type: "WRAPPER", perfMode: "FAST" });

  // In `_applySorting`, buffer `ol.append(el)` calls and skip DOM mutations entirely when
  // children are already in target order, or reorder via atomic `moveBefore`.
  const okSort = wrapPathMethod(`${basePath}._applySorting`, function (wrapped, ...args) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfSheetRenderMerge || !this?.list?.querySelectorAll) {
      return wrapped(...args);
    }
    const lists = this.list.querySelectorAll(".item-list");
    if (!lists?.length) return wrapped(...args);
    const desiredByList = new Map();
    const patched = [];
    let aborted = false;
    const flushBufferedOrder = () => {
      for (let i = 0; i < patched.length; i++) {
        const [listEl, , , listOrigAppend] = patched[i];
        const desired = desiredByList.get(listEl);
        if (desired) {
          desiredByList.delete(listEl);
          for (let j = 0; j < desired.length; j++) listOrigAppend.call(listEl, desired[j]);
        }
      }
    };
    for (let i = 0; i < lists.length; i++) {
      const ol = lists[i];
      if (!ol) continue;
      const hadOwn = Object.prototype.hasOwnProperty.call(ol, "append");
      const prevOwn = hadOwn ? ol.append : null;
      const protoAppend = Object.getPrototypeOf(ol)?.append;
      const origAppend = typeof protoAppend === "function" ? protoAppend : ol.append;
      if (typeof origAppend !== "function") continue;
      patched.push([ol, hadOwn, prevOwn, origAppend]);
      ol.append = function (...nodes) {
        if (!aborted && nodes.length === 1 && nodes[0]?.nodeType === 1) {
          let arr = desiredByList.get(ol);
          if (!arr) {
            arr = [];
            desiredByList.set(ol, arr);
          }
          arr.push(nodes[0]);
          return;
        }
        if (!aborted) {
          aborted = true;
          flushBufferedOrder();
        }
        return origAppend.apply(ol, nodes);
      };
    }
    let threw = false;
    try {
      return wrapped(...args);
    } catch (err) {
      threw = true;
      throw err;
    } finally {
      for (let i = 0; i < patched.length; i++) {
        const [ol, hadOwn, prevOwn] = patched[i];
        if (hadOwn) ol.append = prevOwn;
        else delete ol.append;
      }
      if (!threw && !aborted) {
        for (const [ol, desired] of desiredByList) {
          reorderListChildrenMinimal(ol, desired);
        }
      }
    }
  }, { key: "sheets:itemListControlsSortingMoveBefore", type: "WRAPPER", perfMode: "FAST" });

  if (okGroup && okSort) _ilcPatched = true;
  return _ilcPatched;
}

export function _resetItemListControlsPatchForTests() {
  _ilcPatched = false;
}

function patchDiscoveredSheetClasses() {
  const targets = [
    ...collectSystemSheetTargets(globalThis).map(t => ({ ...t, merger: _merger, prefix: "sheets" })),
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
  patchItemListControlsMoveBefore();
  return patched;
}

export function refreshSheetPerfSettings() {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfSheetRenderMerge) {
    const fullPending = _merger.getTouchedSheets();
    _lazyHiddenTabs.flushAll(fullPending);
    _merger.settleAll();
    _widgetMerger.settleAll();
    _sheetReleaser.clearAll();
  }
}

export function deduplicatePartialSidebarWidgets(app, htmlEl) {
  const activeParts = _activeRenderPartsBySheet.get(app);
  if (!Array.isArray(activeParts) || activeParts.includes("sidebar")) return 0;
  const root = htmlEl?.querySelector ? htmlEl : app?.element;
  if (!root?.querySelectorAll) return 0;
  let removed = 0;
  for (const sel of [".sidebar .stats .sp-bar-container", ".sidebar .stats .fcu-resourcebar"]) {
    const nodes = root.querySelectorAll(sel);
    if (nodes && nodes.length > 1) {
      for (let i = nodes.length - 1; i >= 1; i--) {
        try { nodes[i].remove(); removed++; } catch {}
      }
    }
  }
  return removed;
}

export function installSheetPerfEngine() {
  if (_installed) return;
  _installed = true;

  patchDiscoveredSheetClasses();
  Hooks.once("ready", () => {
    patchDiscoveredSheetClasses();
    // Register after third-party modules (dnd5e-spellpoints, mana-system) so partial lazy-tab renders
    // that do not rebuild `.sidebar` never accumulate duplicate sidebar resource bars.
    Hooks.on("renderActorSheetV2", (app, el) => { deduplicatePartialSidebarWidgets(app, el); });
    Hooks.on("renderCharacterActorSheet", (app, el) => { deduplicatePartialSidebarWidgets(app, el); });
  });
  Hooks.on("renderApplicationV2", (app) => {
    _sheetReleaser.cancel(app);
  });
  Hooks.on("closeApplicationV2", (app) => {
    _lazyHiddenTabs.onClose(app);
    _sheetReleaser.schedule(app);
  });
}
