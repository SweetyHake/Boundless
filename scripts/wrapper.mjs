import { MODULE_ID } from "./utils.mjs";

/**
 * Unified, non-conflicting `libWrapper` registry and composable middleware host
 * for Boundless (Foundry VTT v14+).
 *
 * Guarantees:
 *  1. Strictly uses `libWrapper.register(...)` — zero monkey-patch fallbacks.
 *  2. Deduplicates by canonical `(ownerObject, propName)` via WeakMap so path
 *     aliases (e.g. `TextEditor.enrichHTML` vs `foundry.applications.ux.TextEditor.enrichHTML`)
 *     never cause duplicate-registration `LibWrapperPackageError`.
 *  3. Supports multiple independent Boundless subsystems ("slots") sharing one
 *     `libWrapper` host per `(ownerObject, propName)`, eliminating internal
 *     collisions such as `PerceptionManager.prototype.update`.
 *  4. Enforces non-conflicting wrapper types (`WRAPPER` / `MIXED` / `LISTENER`
 *     only; forbids `OVERRIDE` and rejects generator functions for `WRAPPER`).
 *  5. Auto-upgrades/downgrades the host type when slots are added or removed,
 *     and unregisters cleanly via `libWrapper.unregister` once the last slot
 *     detaches.
 */

const VALID_TYPES = new Set(["WRAPPER", "MIXED", "LISTENER"]);
const VALID_PERF_MODES = new Set(["AUTO", "FAST", "NORMAL"]);

/**
 * Live diagnostics map of registered Boundless wrapper hosts, keyed by target path.
 * @type {Map<string, { via: "libWrapper", active: boolean, type: string, perfMode: string, slots: string[] }>}
 */
export const activePatches = new Map();

/** @type {WeakMap<object, Map<string, object>>} ownerObj -> (propKey -> host) */
let _hostsByOwner = new WeakMap();
/** @type {Map<string, object>} path -> host */
const _hostsByPath = new Map();
/** @type {WeakMap<object, Set<string>>} libWrapperRef -> Set<dedupKey> */
let _ignoredByLibWrapper = new WeakMap();

let _slotOrderSeq = 0;

function isGeneratorFn(fn) {
  const name = fn?.constructor?.name;
  return name === "GeneratorFunction" || name === "AsyncGeneratorFunction";
}

function getIgnoredSetFor(lw) {
  let set = _ignoredByLibWrapper.get(lw);
  if (!set) {
    set = new Set();
    _ignoredByLibWrapper.set(lw, set);
  }
  return set;
}

/**
 * Parse a libWrapper-compatible target path into segments, supporting both dot
 * notation (`a.b.c`) and quoted bracket indexing (`a["b.c"].d`, `a['b\'c'].d`).
 * @param {string} cleanPath
 * @returns {string[] | null}
 */
function parseTargetSegments(cleanPath) {
  if (typeof cleanPath !== "string" || !cleanPath) return null;
  const segments = [];
  let i = 0;
  const len = cleanPath.length;

  while (i < len) {
    if (cleanPath[i] === ".") {
      if (i === 0 || i === len - 1) return null;
      i++;
      if (cleanPath[i] === "." || cleanPath[i] === "[") return null;
    }

    if (cleanPath[i] === "[") {
      if (segments.length === 0) return null;
      const quote = cleanPath[i + 1];
      if (quote !== "\"" && quote !== "'") return null;
      i += 2;
      let key = "";
      let closed = false;
      while (i < len) {
        const ch = cleanPath[i];
        if (ch === "\\" && i + 1 < len) {
          key += cleanPath[i + 1];
          i += 2;
          continue;
        }
        if (ch === quote) {
          if (cleanPath[i + 1] !== "]") return null;
          i += 2;
          closed = true;
          break;
        }
        key += ch;
        i++;
      }
      if (!closed) return null;
      segments.push(key);
      if (i < len && cleanPath[i] !== "." && cleanPath[i] !== "[") return null;
    } else {
      let start = i;
      while (i < len && cleanPath[i] !== "." && cleanPath[i] !== "[") i++;
      const seg = cleanPath.slice(start, i);
      if (!seg) return null;
      segments.push(seg);
    }
  }
  return segments.length ? segments : null;
}

/**
 * Resolve a Foundry v14 class constructor and its canonical global path without
 * touching deprecated proxies such as `foundry.canvas.tokens` or global `TextEditor`.
 * @param {string} className
 * @returns {{ cls: Function | null, path: string | null }}
 */
export function resolveFoundryClass(className) {
  const roots = [];
  if (globalThis.foundry) {
    if (className === "TextEditor" && globalThis.foundry.applications?.ux?.TextEditor) {
      const te = globalThis.foundry.applications.ux.TextEditor;
      if (te.implementation && te.implementation !== te) {
        return { cls: te.implementation, path: "foundry.applications.ux.TextEditor.implementation" };
      }
      return { cls: te, path: "foundry.applications.ux.TextEditor" };
    }
    if (className === "FilePicker") {
      if (globalThis.CONFIG?.ux?.FilePicker) {
        return { cls: globalThis.CONFIG.ux.FilePicker, path: "CONFIG.ux.FilePicker" };
      }
      const fp = globalThis.foundry.applications?.apps?.FilePicker;
      if (fp?.implementation) {
        return { cls: fp.implementation, path: "foundry.applications.apps.FilePicker.implementation" };
      }
      if (fp) {
        return { cls: fp, path: "foundry.applications.apps.FilePicker" };
      }
    }
    if (foundry.documents && typeof foundry.documents === "object") {
      roots.push(["foundry.documents", foundry.documents]);
    }
    if (foundry.dice && typeof foundry.dice === "object") {
      roots.push(["foundry.dice", foundry.dice]);
    }
    for (const [topName, top] of [["canvas", foundry.canvas], ["applications", foundry.applications]]) {
      if (!top || typeof top !== "object") continue;
      for (const ns of Object.keys(top)) {
        // Skip deprecated Foundry v14 proxy `foundry.canvas.tokens` BEFORE reading its getter to avoid compatibility warnings
        if (topName === "canvas" && ns === "tokens") continue;
        const mod = top[ns];
        if (mod && typeof mod === "object") roots.push([`foundry.${topName}.${ns}`, mod]);
      }
    }
  }
  roots.push(["", globalThis]);
  for (const [prefix, mod] of roots) {
    if (!mod?.[className]) continue;
    const base = prefix ? `${prefix}.${className}` : className;
    return { cls: mod[className], path: base };
  }
  return { cls: null, path: null };
}

/**
 * Resolve a dot-delimited global path (with optional `#set` suffix) to its owner object and property name.
 * Returns `{ owner: null, prop: null, isSetter: false }` if any intermediate segment is missing.
 * @param {string} fullPath
 * @returns {{ owner: object | null, prop: string | null, isSetter: boolean }}
 */
export function resolveTargetPath(fullPath) {
  if (typeof fullPath !== "string" || !fullPath) {
    return { owner: null, prop: null, isSetter: false };
  }
  const isSetter = fullPath.endsWith("#set");
  const clean = isSetter ? fullPath.slice(0, -4) : fullPath;
  const parts = parseTargetSegments(clean);
  if (!parts || !parts.length) {
    return { owner: null, prop: null, isSetter };
  }
  if (parts.length === 1) {
    const prop = parts[0];
    return prop in globalThis
      ? { owner: globalThis, prop, isSetter }
      : { owner: null, prop: null, isSetter };
  }
  let cur = globalThis;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = cur?.[parts[i]];
    if (cur == null || (typeof cur !== "object" && typeof cur !== "function")) {
      return { owner: null, prop: null, isSetter };
    }
  }
  return { owner: cur, prop: parts[parts.length - 1], isSetter };
}

function getPropKey(prop, isSetter) {
  return isSetter ? `${prop}#set` : prop;
}

function computeEffectiveType(slots) {
  if (!slots.length) return "WRAPPER";
  if (slots.every((s) => s.type === "LISTENER")) return "LISTENER";
  if (slots.some((s) => s.type === "MIXED")) return "MIXED";
  return "WRAPPER";
}

function computeEffectivePerfMode(slots) {
  let mode = "AUTO";
  for (const s of slots) {
    const pm = s.perfMode || "AUTO";
    if (pm === "AUTO") continue;
    if (mode === "AUTO") mode = pm;
    else if (mode !== pm) return "AUTO";
  }
  return mode;
}

function buildChainDispatch(slots, isListenerHost) {
  if (isListenerHost) {
    if (slots.length === 1) {
      const fn = slots[0].fn;
      return function (...args) {
        return fn.apply(this, args);
      };
    }
    const fns = slots.map((s) => s.fn);
    return function (...args) {
      for (let i = 0; i < fns.length; i++) {
        fns[i].apply(this, args);
      }
    };
  }

  const listenerFns = [];
  const chainFns = [];
  for (let i = 0; i < slots.length; i++) {
    if (slots[i].type === "LISTENER") listenerFns.push(slots[i].fn);
    else chainFns.push(slots[i].fn);
  }

  if (chainFns.length === 0) {
    return function (wrapped, ...args) {
      for (let i = 0; i < listenerFns.length; i++) {
        listenerFns[i].apply(this, args);
      }
      return wrapped(...args);
    };
  }

  if (listenerFns.length === 0 && chainFns.length === 1) {
    return chainFns[0];
  }

  return function (wrapped, ...args) {
    const self = this;
    for (let i = 0; i < listenerFns.length; i++) {
      listenerFns[i].apply(self, args);
    }
    if (chainFns.length === 1) {
      return chainFns[0].call(self, wrapped, ...args);
    }
    const runAt = (i) => function (...stepArgs) {
      const ctx = (this !== undefined && this !== globalThis) ? this : self;
      if (i < chainFns.length) {
        return chainFns[i].call(ctx, runAt(i + 1), ...stepArgs);
      }
      return wrapped.apply(ctx, stepArgs);
    };
    return runAt(0).apply(self, args);
  };
}

function createEntryFn(host, isListenerHost) {
  return isListenerHost
    ? function (...args) {
        return host.dispatch.apply(this, args);
      }
    : function (wrapped, ...args) {
        return host.dispatch.call(this, wrapped, ...args);
      };
}

function isHostTracked(host) {
  if (!host || host.libWrapperRef !== globalThis.libWrapper) return false;
  if (host.owner && host.propKey) {
    if (_hostsByOwner.get(host.owner)?.get(host.propKey) === host) return true;
  }
  for (const p of host.paths) {
    if (_hostsByPath.get(p) === host) return true;
  }
  return false;
}

function syncActivePatchEntry(host) {
  const entry = {
    via: "libWrapper",
    active: true,
    type: host.registeredType,
    perfMode: host.registeredPerfMode,
    slots: host.slots.map((s) => s.key)
  };
  for (const p of host.paths) {
    activePatches.set(p, entry);
  }
}

function deleteHostRecords(host) {
  if (host.owner && host.propKey) {
    const map = _hostsByOwner.get(host.owner);
    if (map?.get(host.propKey) === host) {
      map.delete(host.propKey);
    }
  }
  for (const p of host.paths) {
    if (_hostsByPath.get(p) === host) _hostsByPath.delete(p);
    activePatches.delete(p);
  }
}

function registerHostInLibWrapper(host, type, perfMode) {
  const lw = globalThis.libWrapper;
  if (typeof lw?.register !== "function") {
    throw new Error("libWrapper.register is unavailable");
  }
  const lwOpts = perfMode && perfMode !== "AUTO" ? { perf_mode: perfMode } : undefined;
  const wrapperId = lwOpts
    ? lw.register(MODULE_ID, host.primaryPath, host.entryFn, type, lwOpts)
    : lw.register(MODULE_ID, host.primaryPath, host.entryFn, type);
  host.wrapperId = typeof wrapperId === "number" ? wrapperId : null;
  host.registeredType = type;
  host.registeredPerfMode = perfMode;
  host.libWrapperRef = lw;
}

function unregisterHostFromLibWrapper(host) {
  const lw = host.libWrapperRef ?? globalThis.libWrapper;
  if (typeof lw?.unregister !== "function") return false;
  const target = host.wrapperId ?? host.primaryPath;
  try {
    lw.unregister(MODULE_ID, target, false);
    return true;
  } catch {
    return false;
  }
}

function findExistingHost(fullPath, owner, propKey) {
  const lw = globalThis.libWrapper;
  let host = null;
  if (owner && propKey) {
    host = _hostsByOwner.get(owner)?.get(propKey) ?? null;
  }
  if (!host) {
    const byPath = _hostsByPath.get(fullPath) ?? null;
    if (byPath) {
      // If the global path now resolves to a DIFFERENT object (e.g. a module replaced
      // `CONFIG.ux.FilePicker` or `canvas.tokens.objects` recreated without teardown),
      // do not alias the new object onto the stale host; detach the stale path binding.
      if (owner && byPath.owner && byPath.owner !== owner) {
        byPath.paths.delete(fullPath);
        _hostsByPath.delete(fullPath);
        activePatches.delete(fullPath);
        if (byPath.paths.size === 0) {
          unregisterHostFromLibWrapper(byPath);
          deleteHostRecords(byPath);
        }
        return null;
      }
      host = byPath;
    }
  }
  if (host && host.libWrapperRef !== lw) {
    // Test suite replaced globalThis.libWrapper mock -> discard stale host tracking cleanly.
    deleteHostRecords(host);
    return null;
  }
  return host;
}

/**
 * Safely register a conflict-ignore declaration with `libWrapper` for known
 * cooperative modules (only when at least one of those modules is active).
 * @param {string | string[]} otherModuleIds
 * @param {string | string[]} targets
 * @param {{ ignore_errors?: boolean }} [opts]
 * @returns {boolean}
 */
export function ignoreWrapperConflicts(otherModuleIds, targets, opts = {}) {
  const lw = globalThis.libWrapper;
  if (typeof lw?.ignore_conflicts !== "function") return false;
  const ids = (Array.isArray(otherModuleIds) ? otherModuleIds : [otherModuleIds])
    .filter((id) => typeof id === "string" && id && globalThis.game?.modules?.get?.(id)?.active);
  const tList = (Array.isArray(targets) ? targets : [targets])
    .filter((t) => typeof t === "string" && t);
  if (!ids.length || !tList.length) return false;

  const ignoredSet = getIgnoredSetFor(lw);
  const dedupKey = `${ids.slice().sort().join(",")}|${tList.slice().sort().join(",")}|${Boolean(opts.ignore_errors)}`;
  if (ignoredSet.has(dedupKey)) return true;

  try {
    lw.ignore_conflicts(MODULE_ID, ids, tList, opts);
    ignoredSet.add(dedupKey);
    return true;
  } catch (err) {
    console.warn(`${MODULE_ID} | libWrapper.ignore_conflicts failed for [${tList.join(", ")}]:`, err);
    return false;
  }
}

/**
 * Register a composable, non-conflicting `libWrapper` slot on any globally reachable
 * Foundry, system, or module method path.
 *
 * Multiple Boundless subsystems may register distinct `key` slots against the same
 * method (even via path aliases); Boundless registers a single `libWrapper` host
 * per canonical `(owner, prop)` and chains its internal slots cleanly.
 *
 * @param {string} fullPath
 * @param {Function} wrapperFn  Receives `(wrapped, ...args)` with `this` bound (or `(...args)` for `LISTENER`).
 * @param {{
 *   type?: "WRAPPER"|"MIXED"|"LISTENER",
 *   key?: string,
 *   priority?: number,
 *   perfMode?: "AUTO"|"FAST"|"NORMAL",
 *   ignoreConflictsWith?: string | string[]
 * }} [opts]
 * @returns {{ fullPath: string, key: string, type: string, viaLibWrapper: true, unregister: () => boolean } | null}
 */
export function registerWrapper(fullPath, wrapperFn, opts = {}) {
  if (!fullPath || typeof fullPath !== "string" || typeof wrapperFn !== "function") return null;

  const type = opts.type ?? "MIXED";
  if (!VALID_TYPES.has(type)) {
    console.error(`${MODULE_ID} | Refusing unsupported/conflicting wrapper type "${type}" for ${fullPath}; use WRAPPER, MIXED, or LISTENER.`);
    return null;
  }
  if (type === "WRAPPER" && isGeneratorFn(wrapperFn)) {
    console.error(`${MODULE_ID} | Refusing generator function as WRAPPER for ${fullPath}; call wrapped() synchronously before returning an iterator.`);
    return null;
  }

  const perfMode = VALID_PERF_MODES.has(opts.perfMode) ? opts.perfMode : "AUTO";
  const slotKey = opts.key || fullPath;
  const priority = Number.isFinite(opts.priority) ? opts.priority : 0;

  if (typeof globalThis.libWrapper?.register !== "function") {
    console.error(`${MODULE_ID} | libWrapper is required for ${fullPath}`);
    return null;
  }

  const { owner, prop, isSetter } = resolveTargetPath(fullPath);
  const propKey = prop ? getPropKey(prop, isSetter) : null;
  let host = findExistingHost(fullPath, owner, propKey);

  if (host) {
    const existingSlot = host.slots.find((s) => s.key === slotKey);
    if (existingSlot) {
      if (!host.paths.has(fullPath)) {
        host.paths.add(fullPath);
        _hostsByPath.set(fullPath, host);
        syncActivePatchEntry(host);
      }
      if (opts.ignoreConflictsWith) {
        ignoreWrapperConflicts(opts.ignoreConflictsWith, fullPath);
      }
      return existingSlot.handle;
    }

    const prevSlots = host.slots.slice();
    const prevDispatch = host.dispatch;
    const prevEntryFn = host.entryFn;
    const prevType = host.registeredType;
    const prevPerf = host.registeredPerfMode;

    const slot = {
      key: slotKey,
      fn: wrapperFn,
      type,
      priority,
      perfMode,
      order: ++_slotOrderSeq,
      handle: null
    };

    host.slots.push(slot);
    host.slots.sort((a, b) => (b.priority - a.priority) || (a.order - b.order));
    const nextType = computeEffectiveType(host.slots);
    const nextPerf = computeEffectivePerfMode(host.slots);
    const nextIsListener = nextType === "LISTENER";
    host.dispatch = buildChainDispatch(host.slots, nextIsListener);
    if ((prevType === "LISTENER") !== nextIsListener) {
      host.entryFn = createEntryFn(host, nextIsListener);
    }

    if (opts.ignoreConflictsWith) {
      const ignoreTargets = new Set(host.paths);
      ignoreTargets.add(fullPath);
      ignoreWrapperConflicts(opts.ignoreConflictsWith, Array.from(ignoreTargets));
    }

    if (nextType !== prevType || nextPerf !== prevPerf) {
      unregisterHostFromLibWrapper(host);
      try {
        registerHostInLibWrapper(host, nextType, nextPerf);
      } catch (err) {
        // Roll back host state if re-registration fails.
        host.slots = prevSlots;
        host.dispatch = prevDispatch;
        host.entryFn = prevEntryFn;
        try {
          registerHostInLibWrapper(host, prevType, prevPerf);
        } catch {
          host.slots.length = 0;
          deleteHostRecords(host);
        }
        console.warn(`${MODULE_ID} | libWrapper re-registration failed for ${fullPath}; skipping slot "${slotKey}":`, err);
        return null;
      }
    }

    host.paths.add(fullPath);
    _hostsByPath.set(fullPath, host);
    syncActivePatchEntry(host);

    const handle = {
      fullPath: host.primaryPath,
      key: slotKey,
      type,
      viaLibWrapper: true,
      isActive: () => host.slots.includes(slot) && isHostTracked(host),
      unregister: () => removeSlot(host, slotKey)
    };
    slot.handle = handle;
    return handle;
  }

  const slot = {
    key: slotKey,
    fn: wrapperFn,
    type,
    priority,
    perfMode,
    order: ++_slotOrderSeq,
    handle: null
  };

  host = {
    primaryPath: fullPath,
    paths: new Set([fullPath]),
    owner,
    propKey,
    slots: [slot],
    dispatch: buildChainDispatch([slot], type === "LISTENER"),
    entryFn: null,
    wrapperId: null,
    registeredType: type,
    registeredPerfMode: perfMode,
    libWrapperRef: globalThis.libWrapper
  };

  host.entryFn = createEntryFn(host, type === "LISTENER");

  // Declare cooperative conflict ignores BEFORE libWrapper.register so any immediate
  // conflict check inside libWrapper sees the ignore rule on first registration.
  if (opts.ignoreConflictsWith) {
    ignoreWrapperConflicts(opts.ignoreConflictsWith, fullPath);
  }

  try {
    registerHostInLibWrapper(host, type, perfMode);
  } catch (err) {
    console.warn(`${MODULE_ID} | libWrapper.register failed for ${fullPath}; skipping patch to preserve module compatibility:`, err);
    return null;
  }

  if (owner && propKey) {
    let ownerMap = _hostsByOwner.get(owner);
    if (!ownerMap) {
      ownerMap = new Map();
      _hostsByOwner.set(owner, ownerMap);
    }
    ownerMap.set(propKey, host);
  }
  _hostsByPath.set(fullPath, host);
  syncActivePatchEntry(host);

  const handle = {
    fullPath,
    key: slotKey,
    type,
    viaLibWrapper: true,
    isActive: () => host.slots.includes(slot) && isHostTracked(host),
    unregister: () => removeSlot(host, slotKey)
  };
  slot.handle = handle;
  return handle;
}

function removeSlot(host, slotKey) {
  const idx = host.slots.findIndex((s) => s.key === slotKey);
  if (idx < 0) return false;
  host.slots.splice(idx, 1);

  if (host.slots.length === 0) {
    const ok = unregisterHostFromLibWrapper(host);
    deleteHostRecords(host);
    return ok || true;
  }

  const prevType = host.registeredType;
  const prevPerf = host.registeredPerfMode;
  const prevEntryFn = host.entryFn;
  const nextType = computeEffectiveType(host.slots);
  const nextPerf = computeEffectivePerfMode(host.slots);
  const nextIsListener = nextType === "LISTENER";
  host.dispatch = buildChainDispatch(host.slots, nextIsListener);
  if ((prevType === "LISTENER") !== nextIsListener) {
    host.entryFn = createEntryFn(host, nextIsListener);
  }

  if (nextType !== prevType || nextPerf !== prevPerf) {
    unregisterHostFromLibWrapper(host);
    try {
      registerHostInLibWrapper(host, nextType, nextPerf);
    } catch (err) {
      console.warn(`${MODULE_ID} | libWrapper downgrade re-registration failed for ${host.primaryPath}:`, err);
      // Try restoring previous registration mode so remaining slots stay active.
      host.entryFn = prevEntryFn;
      host.dispatch = buildChainDispatch(host.slots, prevType === "LISTENER");
      try {
        registerHostInLibWrapper(host, prevType, prevPerf);
      } catch {
        // Host is genuinely no longer registered in libWrapper -> purge stale state.
        host.slots.length = 0;
        deleteHostRecords(host);
        return false;
      }
    }
  }
  syncActivePatchEntry(host);
  return true;
}

/**
 * Resolve a Foundry class and register a composable `libWrapper` slot on its
 * prototype or static method.
 *
 * @param {string} className
 * @param {string} method
 * @param {Function} wrapperFn
 * @param {{
 *   type?: "WRAPPER"|"MIXED"|"LISTENER",
 *   key?: string,
 *   priority?: number,
 *   perfMode?: "AUTO"|"FAST"|"NORMAL",
 *   staticOnly?: boolean,
 *   protoOnly?: boolean,
 *   ignoreConflictsWith?: string | string[]
 * }} [opts]
 * @returns {{ original: Function, fullPath: string, key: string, type: string, viaLibWrapper: true, unregister: () => boolean } | null}
 */
export function registerFoundryWrapper(className, method, wrapperFn, opts = {}) {
  const { cls, path } = resolveFoundryClass(className);
  if (!cls) return null;

  const isProto = !opts.staticOnly && cls.prototype && typeof cls.prototype[method] === "function";
  const isStatic = !isProto && !opts.protoOnly && typeof cls[method] === "function";
  if (!isProto && !isStatic) return null;

  const targetObj = isProto ? cls.prototype : cls;
  const fullPath = isProto ? `${path}.prototype.${method}` : `${path}.${method}`;
  const original = targetObj[method];

  const handle = registerWrapper(fullPath, wrapperFn, opts);
  if (!handle) return null;
  return { ...handle, original };
}

/**
 * Unregister a specific slot (by handle or `(fullPath, key)`) or the entire host
 * registered at `fullPath` when `key` is omitted.
 * @param {string | { unregister?: () => boolean }} targetOrHandle
 * @param {string} [slotKey]
 * @returns {boolean}
 */
export function unregisterWrapper(targetOrHandle, slotKey) {
  if (!targetOrHandle) return false;
  if (typeof targetOrHandle === "object" && typeof targetOrHandle.unregister === "function") {
    return Boolean(targetOrHandle.unregister());
  }
  if (typeof targetOrHandle !== "string") return false;

  const { owner, prop, isSetter } = resolveTargetPath(targetOrHandle);
  const propKey = prop ? getPropKey(prop, isSetter) : null;
  const host = findExistingHost(targetOrHandle, owner, propKey);

  if (!host) {
    // Fallback for externally populated activePatches (e.g. legacy tests)
    const existing = activePatches.get(targetOrHandle);
    if (!existing?.active) return false;
    if (existing.via === "libWrapper" && typeof globalThis.libWrapper?.unregister === "function") {
      try {
        globalThis.libWrapper.unregister(MODULE_ID, targetOrHandle, false);
        activePatches.delete(targetOrHandle);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  if (slotKey) {
    return removeSlot(host, slotKey);
  }

  host.slots.length = 0;
  const ok = unregisterHostFromLibWrapper(host);
  deleteHostRecords(host);
  return ok || true;
}

/**
 * Check whether any Boundless wrapper is active on the given path (or any alias of it).
 * @param {string} fullPath
 * @returns {boolean}
 */
export function hasActiveWrapper(fullPath) {
  if (!fullPath) return false;
  const { owner, prop, isSetter } = resolveTargetPath(fullPath);
  const propKey = prop ? getPropKey(prop, isSetter) : null;
  const host = findExistingHost(fullPath, owner, propKey);
  if (host && host.slots.length > 0) return true;
  if (_hostsByPath.has(fullPath)) return false;
  return Boolean(activePatches.get(fullPath)?.active);
}

/**
 * Reset internal tracking maps (for isolated unit tests).
 */
export function _resetWrapperRegistryForTests() {
  _hostsByOwner = new WeakMap();
  _hostsByPath.clear();
  activePatches.clear();
  _ignoredByLibWrapper = new WeakMap();
  _slotOrderSeq = 0;
}
