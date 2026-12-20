import { MODULE_ID } from "./utils.mjs";
import { hasActiveWrapper, wrapPathMethod } from "./perf-patcher.mjs";
import { setEnrichObserver } from "./perf-cpu.mjs";

/**
 * Boundless Diagnostics Suite (Foundry VTT v14+).
 * Lazily imported on demand via `Boundless.perf`:
 *  - `cssBisect()`    — binary-searches stylesheets/rules causing expensive style recalculation.
 *  - `insertTest()`   — identifies which open window/element makes DOM insertion costly.
 *  - `quickCheck()`   — fast DOM insertion vs full style recalc ratio check.
 *  - `profiler`       — ApplicationV2/V1 render profiler with per-phase, per-hook-handler,
 *                       `enrichHTML`, and Chromium Long Animation Frames (LoAF) attribution.
 *
 * All Foundry method instrumentation is registered strictly via `libWrapper` (or hooks into
 * Boundless's existing `TextEditor.enrichHTML` wrapper via `setEnrichObserver`).
 */

export function roundMs(ms) {
  return Math.round(ms * 10) / 10;
}

export function medianMs(times) {
  if (!times.length) return 0;
  const sorted = times.slice().sort((a, b) => a - b);
  return roundMs(sorted[Math.floor(sorted.length / 2)]);
}

/**
 * Compute total length of the union of possibly overlapping `[start, end]` intervals.
 */
export function unionIntervalLength(intervals) {
  if (!intervals?.length) return 0;
  const sorted = intervals
    .filter((iv) => Array.isArray(iv) && iv.length >= 2 && Number.isFinite(iv[0]) && Number.isFinite(iv[1]) && iv[1] >= iv[0])
    .sort((a, b) => a[0] - b[0]);
  if (!sorted.length) return 0;
  let total = 0;
  let [start, end] = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const [a, b] = sorted[i];
    if (a > end) {
      total += end - start;
      start = a;
      end = b;
    } else if (b > end) {
      end = b;
    }
  }
  return total + (end - start);
}

export function withRulesDisabled(rules, fn) {
  const originals = rules.map((rule) => rule.selectorText);
  try {
    for (let i = 0; i < rules.length; i++) {
      rules[i].selectorText = ":not(*)";
    }
    return fn();
  } finally {
    for (let i = 0; i < rules.length; i++) {
      rules[i].selectorText = originals[i];
    }
  }
}

export function styleSheetLabel(href, inlineId, corePrefix = "") {
  if (!href) return `<style>${inlineId ? `#${inlineId}` : ""}`;
  const match = href.match(/((?:modules|systems)\/[^/]+)\/.*?([^/?#]+)(?:[?#].*)?$/);
  return match ? `${match[1]}/.../${match[2]}` : `${corePrefix}${href.split(/[?#]/)[0].split("/").pop()}`;
}

// ---------------------------------------------------------------------------
// 1. DOM Insertion Probe & Quick Check
// ---------------------------------------------------------------------------

export function measureInsert(runs = 3) {
  const style = [];
  const layout = [];
  for (let i = 0; i < runs; i++) {
    const el = document.createElement("div");
    el.style.cssText = "position: fixed; left: -9999px; top: 0; width: 10px; height: 10px;";

    void document.body.offsetHeight;
    const t0 = performance.now();
    document.body.append(el);
    void getComputedStyle(el).color;
    const t1 = performance.now();
    void el.offsetHeight;
    const t2 = performance.now();
    style.push(t1 - t0);
    layout.push(t2 - t1);

    el.remove();
    void document.body.offsetHeight;
  }
  const s = medianMs(style);
  const l = medianMs(layout);
  return { total: roundMs(s + l), style: s, layout: l };
}

function measureFullRecalc(runs = 3) {
  const root = document.documentElement;
  const times = [];
  for (let i = 0; i < runs; i++) {
    void document.body.offsetHeight;
    const t0 = performance.now();
    root.style.setProperty("--boundless-diag-probe", String(i + 1));
    void getComputedStyle(document.body).color;
    times.push(performance.now() - t0);
  }
  root.style.removeProperty("--boundless-diag-probe");
  void document.body.offsetHeight;
  return medianMs(times);
}

function withElementHidden(element, fn) {
  const value = element.style.getPropertyValue("display");
  const priority = element.style.getPropertyPriority("display");
  try {
    element.style.setProperty("display", "none", "important");
    return fn();
  } finally {
    if (value) element.style.setProperty("display", value, priority);
    else element.style.removeProperty("display");
  }
}

function countDomNodes(el) {
  return el.getElementsByTagName("*").length;
}

function describeElement(el) {
  const app = globalThis.foundry?.applications?.instances?.get?.(el.id);
  const name = app ? `${app.constructor.name} "${app.title ?? ""}"` : "";
  const id = el.id ? `#${el.id}` : "";
  const cls = el.classList.length ? `.${[...el.classList].slice(0, 3).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${id}${cls}${name ? ` (${name})` : ""}`;
}

export function insertTest({ runs = 3 } = {}) {
  const result = {
    domNodes: countDomNodes(document.body),
    fullStyleRecalc: measureFullRecalc(runs),
    baseline: measureInsert(runs),
    byElement: []
  };

  for (const el of [...document.body.children]) {
    if (["SCRIPT", "STYLE", "LINK", "TEMPLATE"].includes(el.tagName)) continue;
    if (getComputedStyle(el).display === "none") continue;

    const ms = withElementHidden(el, () => measureInsert(runs));
    result.byElement.push({
      element: describeElement(el),
      nodes: countDomNodes(el),
      insertWithoutIt: ms.total,
      style: ms.style,
      layout: ms.layout,
      saved: roundMs(result.baseline.total - ms.total)
    });
  }

  result.byElement.sort((a, b) => b.saved - a.saved);
  console.group("%cBoundless insertTest", "color: #fff; background: #2c6bed; padding: 1px 5px; border-radius: 3px");
  console.log(`DOM nodes: ${result.domNodes}, full recalc: ${result.fullStyleRecalc} ms, insert: ${result.baseline.total} ms (style ${result.baseline.style}, layout ${result.baseline.layout})`);
  console.table(result.byElement);
  console.groupEnd();
  return result;
}

export function quickCheck({ runs = 5 } = {}) {
  const full = measureFullRecalc(runs);
  const insert = measureInsert(runs);
  const share = full > 0 ? Math.round((insert.style / full) * 100) : 0;
  const bad = insert.style >= 10 && share >= 25;

  const openWindows = globalThis.foundry?.applications?.instances
    ? [...foundry.applications.instances.values()].filter((app) => app.rendered && app.hasFrame).length
    : 0;

  const result = {
    domNodes: countDomNodes(document.body),
    openWindows,
    fullStyleRecalc: full,
    insert: insert.total,
    insertStyle: insert.style,
    share,
    ok: !bad
  };

  console.log(
    `%cBoundless quickCheck%c ${bad ? "ISSUE" : "OK"} insert ${insert.total} ms (style ${insert.style}) = ${share}% of full recalc ${full} ms; nodes ${result.domNodes}, windows ${openWindows}`,
    "color: #fff; background: #2c6bed; padding: 1px 5px; border-radius: 3px",
    "color: inherit"
  );
  return result;
}

// ---------------------------------------------------------------------------
// 2. CSS Bisect
// ---------------------------------------------------------------------------

const SIGNIFICANT_SHARE = 0.2;

function collectDocumentSheets() {
  const sheets = [];
  const visit = (sheet) => {
    let rules;
    try {
      rules = sheet.cssRules;
    } catch {
      return;
    }
    const own = [];
    const walk = (list) => {
      for (const rule of list) {
        if (rule.styleSheet) visit(rule.styleSheet);
        else if (rule.selectorText !== undefined && rule.constructor?.name === "CSSStyleRule") own.push(rule);
        else if (rule.cssRules?.length) walk(rule.cssRules);
      }
    };
    walk(rules);
    if (own.length) {
      const href = sheet.href ?? sheet.ownerRule?.href ?? sheet.ownerNode?.getAttribute?.("href");
      const name = styleSheetLabel(href, sheet.ownerNode?.id, "core/.../");
      sheets.push({ name, group: name.split("/.../")[0], rules: own });
    }
  };
  for (const sheet of document.styleSheets) visit(sheet);
  return sheets;
}

function ruleContext(rule) {
  const parts = [];
  for (let parent = rule.parentRule; parent; parent = parent.parentRule) {
    const idx = parent.cssText.indexOf("{");
    parts.unshift(idx >= 0 ? parent.cssText.slice(0, idx).trim() : parent.cssText.trim());
  }
  return parts.join(" > ");
}

export function cssBisect({ runs = 3, maxSteps = 40 } = {}) {
  const started = performance.now();
  const sheets = collectDocumentSheets();
  const allRules = sheets.flatMap((s) => s.rules);

  const measure = () => measureInsert(runs).style;
  const withOff = (rules) => {
    try {
      return withRulesDisabled(rules, measure);
    } finally {
      void document.body.offsetHeight;
    }
  };

  const baseline = measure();
  const allCssOff = withOff(allRules);
  const result = {
    baseline,
    allCssOff,
    rules: allRules.length,
    sheets: sheets.length,
    byGroup: [],
    bySheet: [],
    culprits: [],
    note: ""
  };

  const finish = () => {
    result.seconds = roundMs((performance.now() - started) / 1000);
    console.group("%cBoundless cssBisect", "color: #fff; background: #2c6bed; padding: 1px 5px; border-radius: 3px");
    console.log(`Insert style: ${result.baseline} ms; without CSS: ${result.allCssOff} ms; rules: ${result.rules}, sheets: ${result.sheets}`);
    if (result.note) console.warn(result.note);
    if (result.byGroup.length) console.table(result.byGroup.slice(0, 15));
    if (result.bySheet.length) console.table(result.bySheet);
    if (result.culprits.length) console.table(result.culprits);
    console.groupEnd();
    result.byGroup = result.byGroup.slice(0, 15);
    return result;
  };

  const potential = baseline - allCssOff;
  if (potential < baseline * 0.5) {
    result.note = "Insertion remains expensive even with all CSS disabled; bottleneck is not CSS selectors.";
    return finish();
  }

  const groups = new Map();
  for (const s of sheets) {
    if (!groups.has(s.group)) groups.set(s.group, []);
    groups.get(s.group).push(s);
  }
  for (const [group, list] of groups) {
    const rules = list.flatMap((s) => s.rules);
    const ms = withOff(rules);
    result.byGroup.push({ group, sheets: list.length, rules: rules.length, without: ms, saved: roundMs(baseline - ms) });
  }
  result.byGroup.sort((a, b) => b.saved - a.saved);

  const topGroup = result.byGroup[0];
  if (!topGroup || topGroup.saved < potential * SIGNIFICANT_SHARE) {
    result.note = "No single module accounts for a significant share; cost is distributed across multiple stylesheets.";
    return finish();
  }

  const sheetEntries = [];
  for (const sheet of groups.get(topGroup.group)) {
    const ms = withOff(sheet.rules);
    sheetEntries.push({
      sheetRef: sheet,
      row: { sheet: sheet.name, rules: sheet.rules.length, without: ms, saved: roundMs(baseline - ms) }
    });
  }
  sheetEntries.sort((a, b) => b.row.saved - a.row.saved);
  result.bySheet = sheetEntries.map((e) => e.row);

  const topSheet = sheetEntries[0]?.sheetRef;
  if (!topSheet) return finish();
  let candidates = topSheet.rules;
  let steps = 0;
  while (candidates.length > 1 && steps < maxSteps) {
    steps++;
    const half = Math.ceil(candidates.length / 2);
    const a = candidates.slice(0, half);
    const b = candidates.slice(half);
    const savedA = baseline - withOff(a);
    const savedB = baseline - withOff(b);
    if (Math.max(savedA, savedB) < potential * SIGNIFICANT_SHARE) {
      result.note = `Stopped bisect at ${candidates.length} rules: slowdown comes from their combination.`;
      break;
    }
    candidates = savedA >= savedB ? a : b;
  }

  for (const rule of candidates.slice(0, 20)) {
    const ms = withOff([rule]);
    result.culprits.push({
      sheet: topSheet.name,
      selector: rule.selectorText,
      context: ruleContext(rule),
      saved: roundMs(baseline - ms)
    });
  }

  return finish();
}

// ---------------------------------------------------------------------------
// 3. Render Profiler (Phases + Hook Handlers + enrichHTML + LoAF)
// ---------------------------------------------------------------------------

const V2_PHASES = [
  "_canRender", "_configureRenderOptions", "_preFirstRender", "_preRender",
  "_prepareContext", "_preparePartContext", "_renderHTML", "_replaceHTML",
  "_renderFrame", "_renderFrameButtons", "_attachFrameListeners", "_updateFrame",
  "_insertElement", "_onFirstRender", "_onRender", "_postRender", "setPosition", "_updatePosition",
  "_createComponent", "_createAdditionalComponents", "applyTidyTheming"
];

const V1_PHASES = ["getData", "_renderInner", "_replaceHTML", "_injectHTML", "activateListeners"];
const MAX_RECORDS = 200;
const MAX_FRAMES = 300;
const SETTLE_DELAY_MS = 250;

const _fnLabelCache = new WeakMap();
function fnLabel(fn) {
  if (typeof fn !== "function") return String(fn);
  let label = _fnLabelCache.get(fn);
  if (!label) {
    const src = Function.prototype.toString.call(fn).replace(/\s+/g, " ").slice(0, 140);
    label = fn.name ? `${fn.name} :: ${src}` : src;
    _fnLabelCache.set(fn, label);
  }
  return label;
}

function describeApp(app) {
  let title = "";
  try { title = app.title ?? ""; } catch {}
  return {
    class: app.constructor?.name ?? "?",
    id: app.id ?? app.appId ?? null,
    title,
    document: app.document?.uuid ?? app.object?.uuid ?? null
  };
}

function shortScriptUrl(url) {
  if (!url) return "(inline)";
  const match = url.match(/\/((?:modules|systems)\/[^/]+)\/.*?([^/?#]+)(?:[?#].*)?$/);
  if (match) return `${match[1]}/.../${match[2]}`;
  return url.split(/[?#]/)[0].split("/").pop() || url;
}

function addTime(target, key, ms) {
  if (target instanceof Map) target.set(key, (target.get(key) ?? 0) + ms);
  else target[key] = (target[key] ?? 0) + ms;
}

function mapRound(obj) {
  return Object.fromEntries(
    Object.entries(obj).sort((a, b) => b[1] - a[1]).map(([k, ms]) => [k, roundMs(ms)])
  );
}

function callHookEntry(entry, args) {
  const { hook, id, fn, once } = entry;
  if (once) Hooks.off(hook, id);
  try {
    return fn(...args);
  } catch (err) {
    const msg = `Error thrown in hooked function '${fn?.name}' for hook '${hook}'`;
    console.warn(`${globalThis.CONST?.vtt ?? "Foundry"} | ${msg}`);
    if (hook !== "error") Hooks.onError?.("Hooks.#call", err, { msg, hook, fn, log: "error" });
  }
}

export class BoundlessRenderProfiler {
  active = false;
  threshold = 50;
  includeUpdates = true;
  records = [];

  #queues = new Map();
  #inFlight = new Set();
  #instancePatches = new Map();
  #frames = [];
  #nextId = 1;
  #observer = null;
  #registeredHandles = [];
  #closeHookIds = [];
  #usesEnrichObserver = false;

  start({ threshold = 50, includeUpdates = true } = {}) {
    this.threshold = Math.max(0, Number(threshold) || 0);
    this.includeUpdates = Boolean(includeUpdates);
    if (this.active) return this;
    this.active = true;

    const profiler = this;
    const AppV2 = globalThis.foundry?.applications?.api?.ApplicationV2;
    if (AppV2?.prototype?.render) {
      const NONE = AppV2.RENDER_STATES?.NONE ?? -1;
      const p = "foundry.applications.api.ApplicationV2.prototype.render";
      const h = wrapPathMethod(p, function (wrapped, options = {}, _options = {}) {
        if (!profiler.active) return wrapped(options, _options);
        const force = typeof options === "boolean" ? options : Boolean(options?.force);
        const isFirst = (this.state ?? 0) <= NONE;
        if (isFirst && !force) return wrapped(options, _options);
        if (!isFirst && !profiler.includeUpdates) return wrapped(options, _options);
        profiler.#patchInstance(this, V2_PHASES);
        return profiler.#track(this, () => wrapped(options, _options), { isFirst, force, version: 2 });
      }, { key: "diagnostics:appV2Render", type: "WRAPPER" });
      if (h) this.#registeredHandles.push(h);
    }

    const AppV1 = globalThis.foundry?.appv1?.api?.Application;
    if (AppV1?.prototype?._render) {
      const p = "foundry.appv1.api.Application.prototype._render";
      const h = wrapPathMethod(p, function (wrapped, force = false, options = {}) {
        if (!profiler.active) return wrapped(force, options);
        const isFirst = !this.rendered;
        if (isFirst && !force) return wrapped(force, options);
        if (!isFirst && !profiler.includeUpdates) return wrapped(force, options);
        profiler.#patchInstance(this, V1_PHASES);
        return profiler.#track(this, () => wrapped(force, options), { isFirst, force, version: 1 });
      }, { key: "diagnostics:appV1Render", type: "WRAPPER" });
      if (h) this.#registeredHandles.push(h);
    }

    if (typeof globalThis.Hooks?.callAll === "function") {
      const p = "Hooks.callAll";
      const h = wrapPathMethod(p, function (wrapped, hook, ...args) {
        if (!profiler.active) return wrapped(hook, ...args);
        const record = profiler.#recordForHook(args[0]);
        if (!record) return wrapped(hook, ...args);
        const entries = Hooks.events?.[hook];
        if (!entries) return true;
        const t0 = performance.now();
        for (const entry of Array.from(entries)) {
          const start = performance.now();
          callHookEntry(entry, args);
          profiler.#addHandler(record, hook, entry.fn, performance.now() - start);
        }
        addTime(record.hooks, hook, performance.now() - t0);
        return true;
      }, { key: "diagnostics:hooksCallAll", type: "MIXED", ignoreConflictsWith: ["ag-perf-core"] });
      if (h) this.#registeredHandles.push(h);
    }

    // Hook into Boundless's existing TextEditor.enrichHTML wrapper if present to avoid duplicate libWrapper registration.
    const cpuEnrichAlreadyWrapped = hasActiveWrapper("foundry.applications.ux.TextEditor.implementation.enrichHTML")
      || hasActiveWrapper("foundry.applications.ux.TextEditor.enrichHTML")
      || hasActiveWrapper("TextEditor.enrichHTML");
    if (cpuEnrichAlreadyWrapped) {
      this.#usesEnrichObserver = true;
      setEnrichObserver((start, end) => this.#recordEnrichInterval(start, end));
    } else {
      const te = globalThis.foundry?.applications?.ux?.TextEditor;
      const p = (te?.implementation && te.implementation !== te && typeof te.implementation.enrichHTML === "function")
        ? "foundry.applications.ux.TextEditor.implementation.enrichHTML"
        : (typeof te?.enrichHTML === "function" ? "foundry.applications.ux.TextEditor.enrichHTML" : null);
      if (p) {
        const h = wrapPathMethod(p, function (wrapped, ...args) {
          if (!profiler.active || !profiler.#inFlight.size) return wrapped(...args);
          const start = performance.now();
          const res = wrapped(...args);
          if (res?.finally) {
            return res.finally(() => profiler.#recordEnrichInterval(start, performance.now()));
          }
          profiler.#recordEnrichInterval(start, performance.now());
          return res;
        }, { key: "diagnostics:enrichHTML", type: "WRAPPER" });
        if (h) this.#registeredHandles.push(h);
      }
    }

    this.#observeFrames();

    if (typeof globalThis.Hooks?.on === "function") {
      this.#closeHookIds.push(["closeApplicationV2", Hooks.on("closeApplicationV2", (app) => this.#unpatchInstance(app))]);
      this.#closeHookIds.push(["closeApplication", Hooks.on("closeApplication", (app) => this.#unpatchInstance(app))]);
    }

    console.info(`${MODULE_ID} | Render profiler started (threshold ${this.threshold} ms).`);
    return this;
  }

  stop() {
    if (!this.active) return this;
    this.active = false;

    if (this.#usesEnrichObserver) {
      setEnrichObserver(null);
      this.#usesEnrichObserver = false;
    }
    for (const h of this.#registeredHandles.splice(0)) {
      h.unregister();
    }
    for (const [hook, id] of this.#closeHookIds.splice(0)) {
      try { Hooks.off?.(hook, id); } catch {}
    }
    if (this.#observer) {
      try { this.#observer.disconnect(); } catch {}
      this.#observer = null;
    }
    for (const app of Array.from(this.#instancePatches.keys())) {
      this.#unpatchInstance(app);
    }
    this.#queues.clear();
    this.#inFlight.clear();
    this.#frames = [];

    console.info(`${MODULE_ID} | Render profiler stopped.`);
    return this;
  }

  clear() {
    this.records = [];
  }

  report() {
    const groups = new Map();
    for (const r of this.records) {
      const key = `${r.app.class}${r.isFirst ? " [open]" : " [update]"}`;
      let g = groups.get(key);
      if (!g) {
        g = { renders: 0, totalSum: 0, max: 0, renderSum: 0, paintSum: 0, enrichSum: 0 };
        groups.set(key, g);
      }
      g.renders++;
      g.totalSum += r.total;
      g.max = Math.max(g.max, r.total);
      g.renderSum += r.render;
      g.paintSum += r.paint;
      g.enrichSum += r.enrich.wall;
    }

    const table = {};
    for (const [key, g] of [...groups.entries()].sort((a, b) => b[1].totalSum - a[1].totalSum)) {
      table[key] = {
        renders: g.renders,
        avg: roundMs(g.totalSum / g.renders),
        max: roundMs(g.max),
        avgRender: roundMs(g.renderSum / g.renders),
        avgPaint: roundMs(g.paintSum / g.renders),
        avgEnrich: roundMs(g.enrichSum / g.renders)
      };
    }
    console.table(table);
    return table;
  }

  async copy() {
    const payload = JSON.stringify({
      foundry: globalThis.game?.version ?? null,
      system: globalThis.game?.system ? `${game.system.id} ${game.system.version}` : null,
      modules: globalThis.game?.modules
        ? [...game.modules.values()].filter((m) => m.active).map((m) => `${m.id} ${m.version}`)
        : [],
      records: this.records
    }, null, 1);
    if (globalThis.game?.clipboard?.copyPlainText) {
      await game.clipboard.copyPlainText(payload);
    }
    return payload;
  }

  #recordEnrichInterval(start, end) {
    if (!this.active || !this.#inFlight.size) return;
    for (const record of this.#inFlight) {
      record.enrich.count++;
      record.enrich.intervals.push([start, end]);
    }
  }

  #recordForHook(firstArg) {
    if (!this.#inFlight.size) return null;
    const own = this.#queues.get(firstArg)?.[0];
    if (own) return own;
    return this.#inFlight.size === 1 ? [...this.#inFlight][0] : null;
  }

  #addHandler(record, hook, fn, ms) {
    const label = fnLabel(fn);
    const key = `${hook}|${label}`;
    let h = record.handlers.get(key);
    if (!h) {
      h = { hook, label, ms: 0, calls: 0 };
      record.handlers.set(key, h);
    }
    h.ms += ms;
    h.calls++;
  }

  #patchInstance(app, phases) {
    if (this.#instancePatches.has(app)) return;
    const profiler = this;
    const patches = [];
    for (const name of phases) {
      const original = app[name];
      if (typeof original !== "function") continue;
      const hadOwn = Object.prototype.hasOwnProperty.call(app, name);
      const wrapped = function (...args) {
        const record = profiler.#queues.get(this)?.[0];
        if (!record) return original.apply(this, args);
        const t0 = performance.now();
        record.started ??= t0;
        const finish = () => {
          const end = performance.now();
          addTime(record.phases, name, end - t0);
          record.phaseIntervals.push([t0, end]);
        };
        let res;
        try {
          res = original.apply(this, args);
        } catch (err) {
          finish();
          throw err;
        }
        if (res instanceof Promise) return res.finally(finish);
        finish();
        return res;
      };
      app[name] = wrapped;
      patches.push({ name, wrapped, original, hadOwn });
    }
    this.#instancePatches.set(app, patches);
  }

  #unpatchInstance(app) {
    const patches = this.#instancePatches.get(app);
    if (!patches) return;
    this.#instancePatches.delete(app);
    for (const { name, wrapped, original, hadOwn } of patches) {
      if (app[name] !== wrapped) continue;
      if (hadOwn) app[name] = original;
      else delete app[name];
    }
  }

  #track(app, run, { isFirst, force, version }) {
    const record = {
      id: this.#nextId++,
      app: describeApp(app),
      version,
      isFirst,
      force,
      called: performance.now(),
      started: null,
      rendered: null,
      settled: null,
      phases: {},
      phaseIntervals: [],
      hooks: {},
      handlers: new Map(),
      enrich: { count: 0, intervals: [] }
    };

    let queue = this.#queues.get(app);
    if (!queue) {
      queue = [];
      this.#queues.set(app, queue);
    }
    queue.push(record);
    this.#inFlight.add(record);

    const finish = (error) => {
      record.rendered = performance.now();
      record.error = error ? String(error?.message ?? error) : null;
      queue.shift();
      if (!queue.length && this.#queues.get(app) === queue) this.#queues.delete(app);
      this.#inFlight.delete(record);
      this.#settle(record);
    };

    let promise;
    try {
      promise = run();
    } catch (err) {
      finish(err);
      throw err;
    }
    Promise.resolve(promise).then(() => finish(null), (err) => finish(err));
    return promise;
  }

  #settle(record) {
    const doneFrame = () => {
      record.settled = performance.now();
      setTimeout(() => {
        if (!this.active) return;
        const summary = this.#summarize(record);
        this.records.push(summary);
        if (this.records.length > MAX_RECORDS) this.records.shift();
        if (summary.total >= this.threshold) this.#printRecord(summary);
      }, SETTLE_DELAY_MS);
    };
    if (typeof globalThis.requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(doneFrame));
    } else {
      setTimeout(doneFrame, 0);
    }
  }

  #observeFrames() {
    const PO = globalThis.PerformanceObserver;
    if (!PO || !PO.supportedEntryTypes?.includes?.("long-animation-frame")) return;
    try {
      const obs = new PO((list) => {
        this.#frames.push(...list.getEntries());
        if (this.#frames.length > MAX_FRAMES) {
          this.#frames.splice(0, this.#frames.length - MAX_FRAMES);
        }
      });
      obs.observe({ type: "long-animation-frame", buffered: false });
      this.#observer = obs;
    } catch {}
  }

  #summarize(record) {
    const begin = record.called;
    const end = record.settled;
    const frames = this.#frames.filter((f) => f.startTime < end && f.startTime + f.duration > begin);

    const scripts = new Map();
    let styleLayout = 0;
    let forcedLayout = 0;
    let blocking = 0;
    for (const f of frames) {
      blocking += f.blockingDuration ?? 0;
      if (f.styleAndLayoutStart) styleLayout += f.startTime + f.duration - f.styleAndLayoutStart;
      for (const s of f.scripts ?? []) {
        forcedLayout += s.forcedStyleAndLayoutDuration ?? 0;
        const key = `${shortScriptUrl(s.sourceURL)} ${s.sourceFunctionName || s.invoker || ""}`.trim();
        addTime(scripts, key, s.duration);
      }
    }

    const handlers = [...record.handlers.values()]
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 15)
      .map((h) => ({ hook: h.hook, handler: h.label, ms: roundMs(h.ms), calls: h.calls }));

    return {
      id: record.id,
      app: record.app,
      version: record.version,
      isFirst: record.isFirst,
      force: record.force,
      error: record.error,
      total: roundMs(end - begin),
      queued: roundMs((record.started ?? record.rendered) - begin),
      render: roundMs(record.rendered - begin),
      outsidePhases: roundMs(Math.max(0, record.rendered - (record.started ?? record.rendered) - unionIntervalLength(record.phaseIntervals))),
      paint: roundMs(end - record.rendered),
      phases: mapRound(record.phases),
      hooks: mapRound(record.hooks),
      handlers,
      enrich: {
        count: record.enrich.count,
        wall: roundMs(unionIntervalLength(record.enrich.intervals)),
        sum: roundMs(record.enrich.intervals.reduce((acc, [a, b]) => acc + (b - a), 0))
      },
      frames: {
        count: frames.length,
        duration: roundMs(frames.reduce((acc, f) => acc + f.duration, 0)),
        blocking: roundMs(blocking),
        styleLayout: roundMs(styleLayout),
        forcedLayout: roundMs(forcedLayout),
        scripts: [...scripts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([script, ms]) => ({ script, ms: roundMs(ms) }))
      }
    };
  }

  #printRecord(r) {
    const label = r.app.title ? `${r.app.class} "${r.app.title}"` : r.app.class;
    console.groupCollapsed(
      `%cBoundless profiler%c ${label} ${r.total} ms ${r.isFirst ? "[open]" : "[update]"} | render ${r.render}, paint ${r.paint}, enrich ${r.enrich.wall} (${r.enrich.count})`,
      "color: #fff; background: #2c6bed; padding: 1px 5px; border-radius: 3px",
      "color: inherit"
    );
    if (r.error) console.warn("Render error:", r.error);
    console.log("Phases (ms):", r.phases);
    console.log(`Queued: ${r.queued} ms, outside measured phases: ${r.outsidePhases} ms`);
    if (Object.keys(r.hooks).length) console.log("Hooks (ms):", r.hooks);
    if (r.handlers.length) console.table(r.handlers);
    if (r.frames.count) {
      console.log(`LoAF: ${r.frames.count}, duration ${r.frames.duration} ms, blocking ${r.frames.blocking}, style/layout ${r.frames.styleLayout}, forced ${r.frames.forcedLayout}`);
      if (r.frames.scripts.length) console.table(r.frames.scripts);
    }
    console.groupEnd();
  }
}

export const renderProfiler = new BoundlessRenderProfiler();
