import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  activePatches,
  resolveFoundryClass,
  resolveTargetPath,
  registerWrapper,
  registerFoundryWrapper,
  unregisterWrapper,
  ignoreWrapperConflicts,
  hasActiveWrapper,
  _resetWrapperRegistryForTests
} from "../scripts/wrapper.mjs";

/**
 * Faithful miniature libWrapper simulator that enforces real libWrapper v1.13+
 * invariants:
 *  - Rejects duplicate registration by the same module on the same (owner, prop).
 *  - Rejects WRAPPER handlers that fail to invoke `wrapped()` synchronously (or before Promise resolve).
 *  - Tracks wrapper IDs, types, perf_mode, and conflict-ignore declarations.
 */
function createStrictLibWrapperMock() {
  const byOwner = new WeakMap();
  const byId = new Map();
  const registerLog = [];
  const unregisterLog = [];
  const ignoreLog = [];
  let nextId = 1;

  function resolve(target) {
    const isSetter = target.endsWith("#set");
    const clean = isSetter ? target.slice(0, -4) : target;
    const parts = clean.split(".");
    const prop = parts.pop();
    let owner = globalThis;
    for (const p of parts) {
      owner = owner?.[p];
      if (!owner) throw new Error(`Could not find target '${target}'`);
    }
    return { owner, prop, isSetter };
  }

  function getHost(owner, prop) {
    let map = byOwner.get(owner);
    if (!map) {
      map = new Map();
      byOwner.set(owner, map);
    }
    let host = map.get(prop);
    if (!host) {
      const orig = owner[prop];
      if (typeof orig !== "function") throw new Error(`Target property '${prop}' is not callable`);
      host = {
        owner,
        prop,
        orig,
        entries: [] // { id, mod, fn, type, perfMode, target }
      };
      owner[prop] = function (...args) {
        const ordered = host.entries.slice().sort((a, b) => {
          const rank = { WRAPPER: 0, MIXED: 1, OVERRIDE: 2, LISTENER: -1 };
          return (rank[a.type] ?? 1) - (rank[b.type] ?? 1);
        });
        const listeners = ordered.filter((e) => e.type === "LISTENER");
        const chain = ordered.filter((e) => e.type !== "LISTENER");
        for (const l of listeners) l.fn.apply(this, args);

        const invoke = (idx) => (...stepArgs) => {
          if (idx >= chain.length) return host.orig.apply(this, stepArgs);
          const entry = chain[idx];
          let called = false;
          const next = (...nArgs) => {
            called = true;
            return invoke(idx + 1)(...nArgs);
          };
          const res = entry.fn.call(this, next, ...stepArgs);
          if (entry.type === "WRAPPER") {
            if (res && typeof res.then === "function") {
              return res.then((val) => {
                if (!called) throw new Error(`LibWrapperPackageError: WRAPPER '${entry.target}' did not chain`);
                return val;
              });
            }
            if (!called) throw new Error(`LibWrapperPackageError: WRAPPER '${entry.target}' did not chain`);
          }
          return res;
        };
        return invoke(0)(...args);
      };
      map.set(prop, host);
    }
    return host;
  }

  const mock = {
    register(mod, target, fn, type = "MIXED", opts = {}) {
      const { owner, prop } = resolve(target);
      const host = getHost(owner, prop);
      if (host.entries.some((e) => e.mod === mod)) {
        throw new Error(`LibWrapperPackageError: A wrapper for '${target}' has already been registered by module '${mod}'.`);
      }
      const id = nextId++;
      const rec = { id, mod, target, fn, type, perfMode: opts?.perf_mode ?? "AUTO", host };
      host.entries.unshift(rec);
      byId.set(id, rec);
      registerLog.push({ id, mod, target, type, perfMode: rec.perfMode });
      return id;
    },
    unregister(mod, idOrTarget) {
      let rec = typeof idOrTarget === "number" ? byId.get(idOrTarget) : null;
      if (!rec && typeof idOrTarget === "string") {
        rec = [...byId.values()].find((r) => r.mod === mod && r.target === idOrTarget);
      }
      if (!rec) return;
      byId.delete(rec.id);
      const idx = rec.host.entries.indexOf(rec);
      if (idx >= 0) rec.host.entries.splice(idx, 1);
      if (rec.host.entries.length === 0) {
        rec.host.owner[rec.host.prop] = rec.host.orig;
        byOwner.get(rec.host.owner)?.delete(rec.host.prop);
      }
      unregisterLog.push({ id: rec.id, mod, target: rec.target });
    },
    ignore_conflicts(mod, ids, targets, opts) {
      ignoreLog.push({ mod, ids, targets, opts });
    }
  };

  return { mock, registerLog, unregisterLog, ignoreLog, byId };
}

test("wrapper.mjs composes multiple slots on the same canonical (owner, prop) without duplicate libWrapper registration", () => {
  const prevLw = globalThis.libWrapper;
  const { mock, registerLog, unregisterLog, byId } = createStrictLibWrapperMock();
  globalThis.libWrapper = mock;
  _resetWrapperRegistryForTests();

  const sharedProto = {
    update(flags) {
      return `orig:${flags.tag}`;
    }
  };
  globalThis.__blTestA = { prototype: sharedProto };
  globalThis.__blTestB = { prototype: sharedProto }; // Path alias pointing to the exact same object!

  try {
    const order = [];
    const h1 = registerWrapper("__blTestA.prototype.update", function (wrapped, flags) {
      order.push("low");
      if (flags.skipLow) return "skipped-low";
      return wrapped({ ...flags, tag: `${flags.tag}+low` });
    }, { key: "slot:low", type: "MIXED", priority: 10, perfMode: "FAST" });

    // Second slot via a DIFFERENT path alias pointing to the SAME prototype object!
    const h2 = registerWrapper("__blTestB.prototype.update", function (wrapped, flags) {
      order.push("high");
      if (flags.skipHigh) return "skipped-high";
      return wrapped({ ...flags, tag: `${flags.tag}+high` });
    }, { key: "slot:high", type: "MIXED", priority: 20, perfMode: "FAST" });

    assert.ok(h1 && h2);
    // Strict libWrapper mock would have thrown if register() had been called twice for the same module!
    assert.equal(registerLog.length, 1);
    assert.equal(registerLog[0].perfMode, "FAST");
    assert.equal(byId.size, 1);
    assert.equal(hasActiveWrapper("__blTestA.prototype.update"), true);
    assert.equal(hasActiveWrapper("__blTestB.prototype.update"), true);

    // Higher priority slot runs outer-first, then lower priority, then original
    assert.equal(sharedProto.update({ tag: "go" }), "orig:go+high+low");
    assert.deepEqual(order, ["high", "low"]);

    // Short-circuit in high priority skips low priority cleanly
    order.length = 0;
    assert.equal(sharedProto.update({ tag: "go", skipHigh: true }), "skipped-high");
    assert.deepEqual(order, ["high"]);

    // Idempotent re-registration of same key returns existing handle without duplicating
    const h2Dup = registerWrapper("__blTestB.prototype.update", () => "never", { key: "slot:high", type: "MIXED" });
    assert.equal(h2Dup, h2);
    assert.equal(registerLog.length, 1);

    // Unregistering one slot keeps the host active with the remaining slot
    assert.equal(h2.unregister(), true);
    assert.equal(byId.size, 1);
    order.length = 0;
    assert.equal(sharedProto.update({ tag: "solo" }), "orig:solo+low");
    assert.deepEqual(order, ["low"]);

    // Unregistering the final slot unregisters from libWrapper and restores original method
    assert.equal(h1.unregister(), true);
    assert.equal(byId.size, 0);
    assert.equal(unregisterLog.length, 1);
    assert.equal(hasActiveWrapper("__blTestA.prototype.update"), false);
    assert.equal(sharedProto.update({ tag: "clean" }), "orig:clean");
  } finally {
    delete globalThis.__blTestA;
    delete globalThis.__blTestB;
    _resetWrapperRegistryForTests();
    globalThis.libWrapper = prevLw;
  }
});

test("wrapper.mjs auto-upgrades WRAPPER -> MIXED and downgrades MIXED -> WRAPPER on slot lifecycle", () => {
  const prevLw = globalThis.libWrapper;
  const { mock, registerLog, byId } = createStrictLibWrapperMock();
  globalThis.libWrapper = mock;
  _resetWrapperRegistryForTests();

  const target = {
    compute(x) { return x * 2; }
  };
  globalThis.__blUpgradeTarget = target;

  try {
    const hWrap = registerWrapper("__blUpgradeTarget.compute", function (wrapped, x) {
      return wrapped(x) + 1;
    }, { key: "slot:wrap", type: "WRAPPER" });

    assert.equal(registerLog.at(-1).type, "WRAPPER");
    assert.equal(target.compute(5), 11);

    // Adding a MIXED slot upgrades the single libWrapper host to MIXED
    const hMixed = registerWrapper("__blUpgradeTarget.compute", function (wrapped, x) {
      if (x < 0) return 0;
      return wrapped(x);
    }, { key: "slot:mixed", type: "MIXED", priority: 5 });

    assert.equal(byId.size, 1);
    assert.equal(registerLog.at(-1).type, "MIXED");
    assert.equal(activePatches.get("__blUpgradeTarget.compute").type, "MIXED");
    assert.equal(target.compute(-3), 0);
    assert.equal(target.compute(5), 11);

    // Removing the MIXED slot downgrades the host back to WRAPPER
    hMixed.unregister();
    assert.equal(byId.size, 1);
    assert.equal(registerLog.at(-1).type, "WRAPPER");
    assert.equal(activePatches.get("__blUpgradeTarget.compute").type, "WRAPPER");
    assert.equal(target.compute(5), 11);

    hWrap.unregister();
    assert.equal(byId.size, 0);
  } finally {
    delete globalThis.__blUpgradeTarget;
    _resetWrapperRegistryForTests();
    globalThis.libWrapper = prevLw;
  }
});

test("wrapper.mjs refuses OVERRIDE, refuses generator functions for WRAPPER, and fails safely without libWrapper", () => {
  const prevLw = globalThis.libWrapper;
  const prevErr = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args.join(" "));

  const { mock, registerLog } = createStrictLibWrapperMock();
  globalThis.libWrapper = mock;
  _resetWrapperRegistryForTests();

  const target = { fn() { return 1; }, *gen() { yield 1; } };
  globalThis.__blGuardTarget = target;

  try {
    // OVERRIDE is forbidden in Boundless
    const rOverride = registerWrapper("__blGuardTarget.fn", () => 2, { type: "OVERRIDE" });
    assert.equal(rOverride, null);
    assert.equal(registerLog.length, 0);

    // Generator function as WRAPPER is forbidden (prevents LibWrapperPackageError crash on world boot)
    const rGen = registerWrapper("__blGuardTarget.gen", function* (wrapped) { yield* wrapped(); }, { type: "WRAPPER" });
    assert.equal(rGen, null);
    assert.equal(registerLog.length, 0);

    // Missing libWrapper returns null without monkey-patching target.fn
    const origFn = target.fn;
    globalThis.libWrapper = undefined;
    const rNoLw = registerWrapper("__blGuardTarget.fn", (wrapped) => wrapped(), { type: "WRAPPER" });
    assert.equal(rNoLw, null);
    assert.equal(target.fn, origFn, "must never monkey-patch when libWrapper is absent");
    assert.ok(errors.length >= 3);
  } finally {
    console.error = prevErr;
    delete globalThis.__blGuardTarget;
    _resetWrapperRegistryForTests();
    globalThis.libWrapper = prevLw;
  }
});

test("ignoreWrapperConflicts only declares ignores for active modules and deduplicates calls", () => {
  const prevLw = globalThis.libWrapper;
  const prevGame = globalThis.game;
  const { mock, ignoreLog } = createStrictLibWrapperMock();
  globalThis.libWrapper = mock;
  _resetWrapperRegistryForTests();

  try {
    globalThis.game = {
      modules: new Map([
        ["gridventory", { active: true }],
        ["inactive-mod", { active: false }]
      ])
    };

    assert.equal(ignoreWrapperConflicts(["inactive-mod"], ["Foo.prototype.bar"]), false);
    assert.equal(ignoreLog.length, 0);

    assert.equal(ignoreWrapperConflicts(["gridventory", "inactive-mod"], ["Foo.prototype.bar"]), true);
    assert.equal(ignoreLog.length, 1);
    assert.deepEqual(ignoreLog[0].ids, ["gridventory"]);
    assert.deepEqual(ignoreLog[0].targets, ["Foo.prototype.bar"]);

    // Repeated identical declaration is deduplicated
    assert.equal(ignoreWrapperConflicts(["gridventory"], ["Foo.prototype.bar"]), true);
    assert.equal(ignoreLog.length, 1);
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.libWrapper = prevLw;
    globalThis.game = prevGame;
  }
});

test("static source audit: all Boundless scripts route wrapping strictly through wrapper.mjs with zero OVERRIDE or stray direct calls", () => {
  const scriptsDir = path.resolve("scripts");
  const files = fs.readdirSync(scriptsDir).filter((f) => f.endsWith(".mjs"));

  for (const file of files) {
    const content = fs.readFileSync(path.join(scriptsDir, file), "utf8");

    if (file !== "wrapper.mjs") {
      // Strip comments before checking runtime calls
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      assert.equal(
        /\blibWrapper\.(register|unregister|unregister_all|ignore_conflicts)\b/.test(stripped),
        false,
        `${file} must not call libWrapper.* directly; use scripts/wrapper.mjs`
      );
      if (file !== "perf-patcher.mjs") {
        assert.equal(
          /\bwrapTargetMethod\b/.test(stripped),
          false,
          `${file} must not use deprecated monkey-patch wrapTargetMethod`
        );
      }
      assert.equal(
        /type\s*:\s*["']OVERRIDE["']/.test(stripped),
        false,
        `${file} must never register an OVERRIDE wrapper`
      );
    }
  }
});

test("resolveFoundryClass prefers v14 TextEditor.implementation and skips deprecated foundry.canvas.tokens proxy", () => {
  const prevFoundry = globalThis.foundry;
  const prevConfig = globalThis.CONFIG;
  let touchedDeprecatedTokens = false;

  class ImplTextEditor { static enrichHTML() {} }
  class WrapperTextEditor { static implementation = ImplTextEditor; static enrichHTML() {} }
  class ImplFilePicker { static upload() {} }

  globalThis.CONFIG = { ux: { FilePicker: ImplFilePicker } };
  globalThis.foundry = {
    canvas: Object.defineProperty({}, "tokens", {
      enumerable: true,
      get() {
        touchedDeprecatedTokens = true;
        return {};
      }
    }),
    applications: {
      ux: { TextEditor: WrapperTextEditor },
      apps: { FilePicker: { implementation: ImplFilePicker } }
    }
  };

  try {
    const te = resolveFoundryClass("TextEditor");
    assert.equal(te.cls, ImplTextEditor);
    assert.equal(te.path, "foundry.applications.ux.TextEditor.implementation");

    const fp = resolveFoundryClass("FilePicker");
    assert.equal(fp.cls, ImplFilePicker);
    assert.equal(fp.path, "CONFIG.ux.FilePicker");

    resolveFoundryClass("NonExistentClass");
    assert.equal(touchedDeprecatedTokens, false, "resolveFoundryClass must never read deprecated foundry.canvas.tokens getter");

    const parsed = resolveTargetPath("foundry.applications.ux.TextEditor.implementation.enrichHTML");
    assert.equal(parsed.owner, ImplTextEditor);
    assert.equal(parsed.prop, "enrichHTML");
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.CONFIG = prevConfig;
  }
});

test("PerceptionManager.prototype.update safely shares one libWrapper host between selection and cpu slots", () => {
  const prevLw = globalThis.libWrapper;
  const { mock, registerLog, byId } = createStrictLibWrapperMock();
  globalThis.libWrapper = mock;
  _resetWrapperRegistryForTests();

  const received = [];
  class FakePerceptionManager {
    update(flags) { received.push(flags); return "ok"; }
  }
  const prevFoundry = globalThis.foundry;
  globalThis.foundry = { canvas: { perception: { PerceptionManager: FakePerceptionManager } } };

  try {
    let bulkDepth = 0;
    const bulkMerged = {};
    const hSel = registerFoundryWrapper("PerceptionManager", "update", function (wrapped, flags = {}, ...rest) {
      if (bulkDepth > 0) {
        Object.assign(bulkMerged, flags);
        return;
      }
      return wrapped(flags, ...rest);
    }, { key: "selection:bulkPerception", type: "MIXED", priority: 20, perfMode: "FAST" });

    let skipOcc = false;
    const hCpu = registerFoundryWrapper("PerceptionManager", "update", function (wrapped, flags, ...rest) {
      if (skipOcc && flags?.refreshOcclusion && Object.keys(flags).length === 1) return;
      return wrapped(flags, ...rest);
    }, { key: "cpu:occlusionGuard", type: "MIXED", priority: 10, perfMode: "FAST" });

    assert.ok(hSel && hCpu);
    assert.equal(registerLog.length, 1, "only ONE libWrapper registration must exist for PerceptionManager.prototype.update");
    assert.equal(byId.size, 1);

    const pm = new FakePerceptionManager();
    // Normal call passes through both slots
    assert.equal(pm.update({ refreshLighting: true }), "ok");
    assert.equal(received.length, 1);

    // CPU occlusion guard blocks redundant refreshOcclusion
    skipOcc = true;
    pm.update({ refreshOcclusion: true });
    assert.equal(received.length, 1);

    // Bulk selection merges flags before CPU slot runs
    bulkDepth = 1;
    pm.update({ refreshVision: true });
    assert.equal(bulkMerged.refreshVision, true);
    assert.equal(received.length, 1);

    hSel.unregister();
    hCpu.unregister();
    assert.equal(byId.size, 0);
  } finally {
    globalThis.foundry = prevFoundry;
    _resetWrapperRegistryForTests();
    globalThis.libWrapper = prevLw;
  }
});

test("wrapper.mjs handles global path owner replacement without aliasing stale host", () => {
  const prevLw = globalThis.libWrapper;
  const { mock, registerLog } = createStrictLibWrapperMock();
  globalThis.libWrapper = mock;
  _resetWrapperRegistryForTests();

  const calls = [];
  const objA = { upload(name) { calls.push(`A:${name}`); return "A"; } };
  const objB = { upload(name) { calls.push(`B:${name}`); return "B"; } };
  globalThis.__blDynamicRoot = { picker: objA };

  try {
    const hA = registerWrapper("__blDynamicRoot.picker.upload", function (wrapped, name) {
      return wrapped(`wrapped-${name}`);
    }, { key: "upload:webp", type: "WRAPPER" });

    assert.ok(hA && hA.isActive());
    assert.equal(hasActiveWrapper("__blDynamicRoot.picker.upload"), true);
    assert.equal(objA.upload("a.png"), "A");
    assert.deepEqual(calls, ["A:wrapped-a.png"]);

    // Another module replaces the class/object at the same global path!
    globalThis.__blDynamicRoot.picker = objB;
    assert.equal(hasActiveWrapper("__blDynamicRoot.picker.upload"), false, "must report false once global path points to a new object");

    const hB = registerWrapper("__blDynamicRoot.picker.upload", function (wrapped, name) {
      return wrapped(`wrapped-${name}`);
    }, { key: "upload:webp", type: "WRAPPER" });

    assert.ok(hB && hB !== hA && hB.isActive());
    assert.equal(registerLog.length, 2, "must register a fresh libWrapper host on the new owner");
    assert.equal(hasActiveWrapper("__blDynamicRoot.picker.upload"), true);
    assert.equal(objB.upload("b.png"), "B");
    assert.deepEqual(calls, ["A:wrapped-a.png", "B:wrapped-b.png"]);

    hA.unregister();
    hB.unregister();
  } finally {
    delete globalThis.__blDynamicRoot;
    _resetWrapperRegistryForTests();
    globalThis.libWrapper = prevLw;
  }
});

test("wrapper.mjs calls ignore_conflicts BEFORE libWrapper.register and tracks per-libWrapper instance", () => {
  const prevLw = globalThis.libWrapper;
  const prevGame = globalThis.game;
  const callOrder = [];

  const makeMock = (tag) => ({
    register(mod, target) {
      callOrder.push(`${tag}:register:${target}`);
      return 1;
    },
    unregister() {},
    ignore_conflicts(mod, ids, targets) {
      callOrder.push(`${tag}:ignore:${ids.join(",")}:${targets.join(",")}`);
    }
  });

  globalThis.game = {
    modules: new Map([["gridventory", { active: true }]])
  };
  globalThis.__blIgnoreTarget = { render() { return "ok"; } };

  try {
    _resetWrapperRegistryForTests();
    globalThis.libWrapper = makeMock("lw1");
    const h1 = registerWrapper("__blIgnoreTarget.render", (w) => w(), {
      key: "slot:1",
      type: "MIXED",
      ignoreConflictsWith: ["gridventory"]
    });
    assert.ok(h1);
    assert.deepEqual(callOrder, [
      "lw1:ignore:gridventory:__blIgnoreTarget.render",
      "lw1:register:__blIgnoreTarget.render"
    ]);

    // Replacing globalThis.libWrapper must allow ignore_conflicts to register again on the new instance
    globalThis.libWrapper = makeMock("lw2");
    const h2 = registerWrapper("__blIgnoreTarget.render", (w) => w(), {
      key: "slot:1",
      type: "MIXED",
      ignoreConflictsWith: ["gridventory"]
    });
    assert.ok(h2);
    assert.deepEqual(callOrder.slice(2), [
      "lw2:ignore:gridventory:__blIgnoreTarget.render",
      "lw2:register:__blIgnoreTarget.render"
    ]);
  } finally {
    delete globalThis.__blIgnoreTarget;
    _resetWrapperRegistryForTests();
    globalThis.libWrapper = prevLw;
    globalThis.game = prevGame;
  }
});

test("wrapper.mjs composes LISTENER with WRAPPER/MIXED, transitions entryFn cleanly, and preserves explicit `this`", () => {
  const prevLw = globalThis.libWrapper;
  const { mock, registerLog, byId } = createStrictLibWrapperMock();
  globalThis.libWrapper = mock;
  _resetWrapperRegistryForTests();

  const events = [];
  const target = {
    tag: "primary",
    run(v) {
      events.push(`orig:${this.tag}:${v}`);
      return `${this.tag}:${v}`;
    }
  };
  const altCtx = { tag: "alt" };
  globalThis.__blComboTarget = target;

  try {
    // Start with a pure LISTENER host
    const hList = registerWrapper("__blComboTarget.run", function (v) {
      events.push(`listener:${this.tag}:${v}`);
    }, { key: "slot:listener", type: "LISTENER" });

    assert.equal(registerLog.at(-1).type, "LISTENER");
    assert.equal(target.run(1), "primary:1");
    assert.deepEqual(events, ["listener:primary:1", "orig:primary:1"]);

    // Add a WRAPPER slot -> upgrades LISTENER host to WRAPPER and updates entryFn!
    events.length = 0;
    const hWrap = registerWrapper("__blComboTarget.run", function (wrapped, v) {
      events.push(`wrap:${this.tag}:${v}`);
      return wrapped.call(altCtx, v + 10);
    }, { key: "slot:wrap", type: "WRAPPER", priority: 10 });

    assert.equal(byId.size, 1);
    assert.equal(registerLog.at(-1).type, "WRAPPER");

    // Add a second WRAPPER slot to verify explicit `this` forwarding across chained slots
    const hWrap2 = registerWrapper("__blComboTarget.run", function (wrapped, v) {
      events.push(`wrap2:${this.tag}:${v}`);
      return wrapped(v + 1);
    }, { key: "slot:wrap2", type: "WRAPPER", priority: 5 });

    assert.equal(target.run(2), "primary:13");
    assert.deepEqual(events, [
      "listener:primary:2",
      "wrap:primary:2",
      "wrap2:alt:12",
      "orig:primary:13"
    ]);

    // Remove WRAPPER slots -> downgrades cleanly back to pure LISTENER host
    hWrap.unregister();
    hWrap2.unregister();
    assert.equal(byId.size, 1);
    assert.equal(registerLog.at(-1).type, "LISTENER");
    events.length = 0;
    assert.equal(target.run(3), "primary:3");
    assert.deepEqual(events, ["listener:primary:3", "orig:primary:3"]);

    hList.unregister();
    assert.equal(byId.size, 0);
  } finally {
    delete globalThis.__blComboTarget;
    _resetWrapperRegistryForTests();
    globalThis.libWrapper = prevLw;
  }
});

test("wrapper.mjs removeSlot rolls back or purges stale records when downgrade re-registration fails", () => {
  const prevLw = globalThis.libWrapper;
  const prevWarn = console.warn;
  console.warn = () => {};
  _resetWrapperRegistryForTests();

  let failRegisterTypes = new Set();
  let idSeq = 1;
  let activeInLw = new Map();
  globalThis.libWrapper = {
    register(_mod, target, _fn, type) {
      if (failRegisterTypes.has(type)) throw new Error(`simulated fail for ${type}`);
      const id = idSeq++;
      activeInLw.set(id, { target, type });
      return id;
    },
    unregister(_mod, id) {
      activeInLw.delete(id);
    }
  };
  globalThis.__blRollbackTarget = { fn() { return 1; } };

  try {
    const hWrap = registerWrapper("__blRollbackTarget.fn", (w) => w(), { key: "s:wrap", type: "WRAPPER" });
    const hMixed = registerWrapper("__blRollbackTarget.fn", (w) => w(), { key: "s:mixed", type: "MIXED" });
    assert.equal(activePatches.get("__blRollbackTarget.fn").type, "MIXED");

    // Simulate downgrade to WRAPPER failing while rollback to MIXED succeeds
    failRegisterTypes = new Set(["WRAPPER"]);
    assert.equal(hMixed.unregister(), true);
    assert.equal(activeInLw.size, 1, "rollback must restore previous MIXED registration");
    assert.equal(activePatches.get("__blRollbackTarget.fn").type, "MIXED");
    assert.equal(hWrap.isActive(), true);

    // Add MIXED again, then fail BOTH downgrade and rollback -> host must be purged, not left active: true
    const hMixed2 = registerWrapper("__blRollbackTarget.fn", (w) => w(), { key: "s:mixed2", type: "MIXED" });
    failRegisterTypes = new Set(["WRAPPER", "MIXED"]);
    assert.equal(hMixed2.unregister(), false);
    assert.equal(activeInLw.size, 0);
    assert.equal(hasActiveWrapper("__blRollbackTarget.fn"), false);
    assert.equal(hWrap.isActive(), false);
  } finally {
    console.warn = prevWarn;
    delete globalThis.__blRollbackTarget;
    _resetWrapperRegistryForTests();
    globalThis.libWrapper = prevLw;
  }
});

test("resolveTargetPath parses libWrapper quoted bracket indexing with dots and escapes", () => {
  const cls = { prototype: { _onLongRest() {} } };
  globalThis.__blBracketRoot = {
    sheetClasses: {
      character: {
        "dnd5e.ActorSheet5eCharacter": { cls },
        "mod's.Sheet": { cls }
      }
    }
  };

  try {
    const p1 = resolveTargetPath('__blBracketRoot.sheetClasses.character["dnd5e.ActorSheet5eCharacter"].cls.prototype._onLongRest');
    assert.equal(p1.owner, cls.prototype);
    assert.equal(p1.prop, "_onLongRest");
    assert.equal(p1.isSetter, false);

    const p2 = resolveTargetPath("__blBracketRoot.sheetClasses.character['mod\\'s.Sheet'].cls.prototype._onLongRest#set");
    assert.equal(p2.owner, cls.prototype);
    assert.equal(p2.prop, "_onLongRest");
    assert.equal(p2.isSetter, true);

    const bad = resolveTargetPath('__blBracketRoot["unterminated.cls');
    assert.equal(bad.owner, null);
    assert.equal(bad.prop, null);
  } finally {
    delete globalThis.__blBracketRoot;
  }
});

test("scene-embedded-dispatcher wraps CONFIG.Scene.documentClass.prototype when it overrides embedded methods and recovers if externally unregistered", async () => {
  const prevLw = globalThis.libWrapper;
  const prevFoundry = globalThis.foundry;
  const prevConfig = globalThis.CONFIG;
  const { mock, registerLog } = createStrictLibWrapperMock();
  globalThis.libWrapper = mock;
  _resetWrapperRegistryForTests();

  const { registerSceneEmbeddedHandler } = await import("../scripts/scene-embedded-dispatcher.mjs");

  const coreCalls = [];
  const subCalls = [];
  class CoreScene {
    async updateEmbeddedDocuments(name, updates) { coreCalls.push({ name, updates }); return updates; }
    async deleteEmbeddedDocuments(name, ids) { coreCalls.push({ name, ids }); return ids; }
  }
  class SubScene extends CoreScene {
    // Subclass defines its own updateEmbeddedDocuments override (does not override deleteEmbeddedDocuments)
    async updateEmbeddedDocuments(name, updates) {
      subCalls.push({ name, updates });
      return super.updateEmbeddedDocuments(name, updates);
    }
  }

  globalThis.foundry = { documents: { Scene: CoreScene } };
  globalThis.CONFIG = { Scene: { documentClass: SubScene } };

  try {
    const scene = new SubScene();
    const unreg1 = registerSceneEmbeddedHandler(scene, "Wall", {
      onUpdate: async (updates) => ({
        handled: updates.filter((u) => u._id.startsWith("vw")),
        remaining: updates.filter((u) => !u._id.startsWith("vw"))
      })
    });

    assert.equal(registerLog[0].target, "CONFIG.Scene.documentClass.prototype.updateEmbeddedDocuments");
    assert.equal(registerLog[1].target, "foundry.documents.Scene.prototype.deleteEmbeddedDocuments");

    // Virtual update must be intercepted BEFORE SubScene.prototype.updateEmbeddedDocuments runs!
    const res = await scene.updateEmbeddedDocuments("Wall", [{ _id: "vw1" }]);
    assert.deepEqual(res, [{ _id: "vw1" }]);
    assert.equal(subCalls.length, 0, "subclass override must not see purely virtual updates");

    // If wrappers are externally unregistered, next registration cleanly re-acquires them
    unregisterWrapper("CONFIG.Scene.documentClass.prototype.updateEmbeddedDocuments");
    const unreg2 = registerSceneEmbeddedHandler(scene, "AmbientLight", {
      onUpdate: async (updates) => ({ handled: updates, remaining: [] })
    });
    assert.equal(hasActiveWrapper("CONFIG.Scene.documentClass.prototype.updateEmbeddedDocuments"), true);

    unreg1();
    unreg2();
    assert.equal(hasActiveWrapper("CONFIG.Scene.documentClass.prototype.updateEmbeddedDocuments"), false);
    assert.equal(hasActiveWrapper("foundry.documents.Scene.prototype.deleteEmbeddedDocuments"), false);
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.libWrapper = prevLw;
    globalThis.foundry = prevFoundry;
    globalThis.CONFIG = prevConfig;
  }
});

test("perf-cpu drag coalescing cooperates with Showstopper drag-attack without throttling programmatic moves or firing stale timers", async () => {
  const prevLw = globalThis.libWrapper;
  const prevFoundry = globalThis.foundry;
  const prevGame = globalThis.game;
  const prevCanvas = globalThis.canvas;
  const prevHooks = globalThis.Hooks;
  const { mock } = createStrictLibWrapperMock();
  globalThis.libWrapper = mock;
  _resetWrapperRegistryForTests();

  const destUpdates = [];
  const dropOrder = [];
  let slowUpdate = false;
  let showstopperLockMode = null; // null | "melee" | "ranged"

  class FakeToken {
    constructor() {
      this.destroyed = false;
      this.layer = { _draggedToken: this };
      this.mouseInteractionManager = { interactionData: { contexts: { a: {} } } };
    }
    _onDragLeftMove(event) {
      this._updateDragDestination(event.interactionData.destination, { snap: !event.shiftKey, customFlag: "keep" });
    }
    _updateDragDestination(point, options = {}) {
      if (slowUpdate) {
        // Burn >= 3.5ms so adaptive drag coalescing activates (_dragRecalcMs >= 2.5ms)
        const end = performance.now() + 4;
        while (performance.now() < end) {}
      }
      destUpdates.push({ point: { ...point }, options: { ...options } });
    }
    _onDragLeftDrop() {
      dropOrder.push("core:drop");
    }
    _addDragWaypoint() {}
    _onDragClickLeft() {}
    _removeDragWaypoint() {}
    _changeDragElevation() {}
    _finalizeDragLeft() {}
    _refreshVisibility() {}
    measureMovementPath() { return {}; }
  }

  globalThis.foundry = {
    canvas: {
      placeables: { Token: FakeToken },
      interaction: { MouseInteractionManager: { emulateMoveEvent() {} } },
      perception: { PerceptionManager: class { update() {} } },
      sources: {
        PointLightSource: class { _updateGeometry() {} },
        PointDarknessSource: class { _updateGeometry() {} },
        PointVisionSource: class { _updateGeometry() {} }
      }
    },
    applications: { ux: { TextEditor: { enrichHTML: async (s) => s } } }
  };
  globalThis.game = { settings: { get: () => false }, modules: new Map() };
  globalThis.canvas = { ready: true, tokens: {} };
  globalThis.Hooks = { on() {}, once() {} };

  const { installCpuPerfEngine, resetCpuCaches } = await import("../scripts/perf-cpu.mjs");

  try {
    installCpuPerfEngine();

    // Register a simulated Showstopper module on _onDragLeftMove (MIXED) and _onDragLeftDrop (WRAPPER)
    mock.register("showstopper", "foundry.canvas.placeables.Token.prototype._onDragLeftMove", function (wrapped, event) {
      if (showstopperLockMode === "melee") {
        // Showstopper computes approach cell and calls _updateDragDestination directly!
        this._updateDragDestination({ x: 777, y: 888 }, { snap: true, source: "showstopper" });
        return;
      }
      if (showstopperLockMode === "ranged") {
        // Showstopper locks ranged target from place without calling wrapped or _updateDragDestination!
        return;
      }
      return wrapped(event);
    }, "MIXED");

    mock.register("showstopper", "foundry.canvas.placeables.Token.prototype._onDragLeftDrop", function (wrapped, event) {
      dropOrder.push(`showstopper:drop:${destUpdates.length}`);
      return wrapped(event);
    }, "WRAPPER");

    const tok = new FakeToken();

    // 1. First slow native move activates adaptive coalescing window
    slowUpdate = true;
    tok._onDragLeftMove({ shiftKey: false, interactionData: { destination: { x: 100, y: 100 } } });
    assert.equal(destUpdates.length, 1);

    // 2. Second immediate native move is coalesced (queued in _dragQ.pending)
    slowUpdate = false;
    tok._onDragLeftMove({ shiftKey: false, interactionData: { destination: { x: 200, y: 200 } } });
    assert.equal(destUpdates.length, 1, "fast follow-up native move should be coalesced");

    // 3. Showstopper melee target lock calls _updateDragDestination(plan.center) -> must execute IMMEDIATELY & cancel stale pending!
    showstopperLockMode = "melee";
    tok._onDragLeftMove({ shiftKey: false, interactionData: { destination: { x: 250, y: 250 } } });
    assert.equal(destUpdates.length, 2, "Showstopper programmatic _updateDragDestination must NOT be throttled");
    assert.deepEqual(destUpdates[1].point, { x: 777, y: 888 });
    assert.equal(destUpdates[1].options.source, "showstopper");

    // Wait past coalescing window -> stale (200, 200) timer MUST NOT fire!
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(destUpdates.length, 2, "cancelled stale timer must never overwrite Showstopper plan.center");

    // 4. Queue another pending native move, then Showstopper ranged lock intercepts _onDragLeftMove without calling _updateDragDestination
    showstopperLockMode = null;
    slowUpdate = true;
    tok._onDragLeftMove({ shiftKey: false, interactionData: { destination: { x: 300, y: 300 } } });
    slowUpdate = false;
    tok._onDragLeftMove({ shiftKey: false, interactionData: { destination: { x: 400, y: 400 } } });
    assert.equal(destUpdates.length, 3);

    showstopperLockMode = "ranged";
    tok._onDragLeftMove({ shiftKey: false, interactionData: { destination: { x: 450, y: 450 } } });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(destUpdates.length, 3, "Showstopper ranged intercept must cancel stale pending drag timer");

    // 5. Queue a pending native move and drop -> Boundless LISTENER must flush BEFORE Showstopper's WRAPPER and preserve extra options!
    showstopperLockMode = null;
    slowUpdate = true;
    tok._onDragLeftMove({ shiftKey: false, interactionData: { destination: { x: 500, y: 500 } } });
    slowUpdate = false;
    tok._onDragLeftMove({ shiftKey: false, interactionData: { destination: { x: 600, y: 600 } } });
    assert.equal(destUpdates.length, 4);

    tok._onDragLeftDrop({ shiftKey: true, interactionData: { destination: { x: 610, y: 620 } } });
    assert.equal(destUpdates.length, 5, "LISTENER on _onDragLeftDrop must synchronously flush pending move");
    assert.deepEqual(destUpdates[4].point, { x: 610, y: 620 });
    assert.equal(destUpdates[4].options.snap, false);
    assert.equal(destUpdates[4].options.customFlag, "keep");
    assert.deepEqual(dropOrder, ["showstopper:drop:5", "core:drop"], "Boundless LISTENER must flush BEFORE Showstopper WRAPPER sees drop");

    resetCpuCaches();
  } finally {
    _resetWrapperRegistryForTests();
    globalThis.libWrapper = prevLw;
    globalThis.foundry = prevFoundry;
    globalThis.game = prevGame;
    globalThis.canvas = prevCanvas;
    globalThis.Hooks = prevHooks;
  }
});
