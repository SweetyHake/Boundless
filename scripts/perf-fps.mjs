import { MODULE_ID } from "./utils.mjs";
import {
  PERF_CONFIG,
  perfStats,
  isAgPerfCoreIdleFpsActive,
  wrapPathMethod
} from "./perf-patcher.mjs";

/**
 * Boundless Adaptive FPS Engine (Foundry VTT v14+).
 *  1. Lowers canvas ticker FPS when browser window loses focus or user is idle (and no CanvasAnimations are active).
 *  2. Restores full FPS immediately on any pointer/keyboard/wheel input or canvas animation.
 *  3. Optional >60 FPS fractional frame pacing (up to 240 FPS) working around PIXI v7's integer `_lastFrame` rounding,
 *     wrapped cleanly via `libWrapper` on `PIXI.Ticker.prototype.update`.
 *  4. Automatically yields when `ag-perf-core`'s own `idleFpsLimiter` is enabled.
 */

const CHECK_INTERVAL_MS = 1000;
const FRAME_TOLERANCE_MS = 0.25;
const INPUT_EVENTS = ["pointermove", "pointerdown", "keydown", "wheel"];

let _installed = false;
let _focused = true;
let _lastActivity = 0;
let _limited = false;
let _activeTicker = null;
let _baseFps = 0;
let _intervalId = null;
let _yieldLogged = false;
let _highFpsScheduler = null;
let _highFpsHandle = null;

/**
 * Compute ceiling and target FPS given core base limit and adaptive rules.
 * Never raises FPS above Foundry's core `baseFps` ceiling (0 means uncapped).
 */
export function computeAdaptiveFpsTarget({
  baseFps = 0,
  maxFps = 0,
  unfocusedFps = 10,
  idleFps = 15,
  idleDelayMs = 5000,
  focused = true,
  idleForMs = 0
} = {}) {
  const safeBase = Number.isFinite(baseFps) && baseFps > 0 ? baseFps : 0;
  const safeMax = Number.isFinite(maxFps) && maxFps > 0 ? Math.min(240, Math.round(maxFps)) : 0;
  const ceiling = (safeMax && safeBase) ? Math.min(safeMax, safeBase) : (safeMax || safeBase);

  const limits = [];
  if (!focused && Number.isFinite(unfocusedFps) && unfocusedFps > 0) {
    limits.push(Math.round(unfocusedFps));
  }
  if (Number.isFinite(idleFps) && idleFps > 0 && idleForMs > Math.max(0, idleDelayMs)) {
    limits.push(Math.round(idleFps));
  }
  if (ceiling > 0) limits.push(ceiling);

  const target = limits.length ? Math.min(...limits) : ceiling;
  return {
    ceiling,
    target,
    limited: target !== ceiling
  };
}

/**
 * Stateful fractional frame scheduler for >60 FPS limits on PIXI v7 tickers.
 * Returns a function `(ticker, wrappedUpdate, now) => result`.
 */
export function createHighFpsScheduler() {
  let limit = 0;
  let lastTime;
  let nextFrame;

  return {
    step(ticker, wrappedUpdate, now = performance.now()) {
      const fps = ticker.maxFPS;
      if (fps <= 60 || now <= ticker.lastTime) {
        limit = 0;
        return wrappedUpdate.call(ticker, now);
      }

      const interval = 1000 / fps;
      if (limit !== fps || lastTime !== ticker.lastTime) {
        limit = fps;
        nextFrame = ticker.lastTime + interval;
      }
      const overdue = now + FRAME_TOLERANCE_MS - nextFrame;
      if (overdue < 0) return;
      nextFrame += (Math.floor(overdue / interval) + 1) * interval;

      // PIXI v7 truncates elapsed time to integer ms (`| 0`); nudge `_lastFrame` so PIXI executes this scheduled frame.
      if (typeof ticker._lastFrame === "number" && (((now - ticker._lastFrame) | 0) < interval)) {
        ticker._lastFrame = now - Math.ceil(interval) - 1;
      }
      const result = wrappedUpdate.call(ticker, now);
      lastTime = ticker.lastTime;
      return result;
    },
    reset() {
      limit = 0;
      lastTime = undefined;
      nextFrame = undefined;
    }
  };
}

function isFpsControlEnabled() {
  if (!PERF_CONFIG.perfEnabled) return false;
  const adaptiveOn = Boolean(PERF_CONFIG.perfAdaptiveFps);
  const customMaxOn = Number(PERF_CONFIG.perfMaxFps) > 0;
  if (!adaptiveOn && !customMaxOn) return false;
  if (isAgPerfCoreIdleFpsActive()) {
    if (!_yieldLogged) {
      _yieldLogged = true;
      console.info(`${MODULE_ID} | AG Perf Core idleFpsLimiter detected; yielding Adaptive FPS.`);
    }
    return false;
  }
  return true;
}

function hasActiveCanvasAnimations() {
  const anims = globalThis.foundry?.canvas?.animation?.CanvasAnimation?.animations;
  if (!anims) return false;
  for (const _ in anims) return true;
  return false;
}

function onFrameCheck() {
  if (!PERF_CONFIG.perfAdaptiveFps || !isFpsControlEnabled()) return;
  if (hasActiveCanvasAnimations()) {
    _lastActivity = performance.now();
    if (_limited) applyAdaptiveFps();
  }
}

function restoreTicker() {
  const ticker = _activeTicker;
  if (ticker) {
    try { ticker.remove?.(onFrameCheck); } catch {}
    const base = ticker === globalThis.canvas?.app?.ticker
      ? (globalThis.canvas?.performance?.fps ?? _baseFps)
      : _baseFps;
    if (base !== undefined && ticker.maxFPS !== base) {
      try { ticker.maxFPS = base; } catch {}
    }
    if (typeof ticker._lastFrame === "number" && typeof ticker.lastTime === "number") {
      ticker._lastFrame = ticker.lastTime;
    }
  }
  _activeTicker = null;
  _limited = false;
  _highFpsScheduler?.reset();
}

function releaseHighFpsWrapper() {
  if (_highFpsHandle) {
    _highFpsHandle.unregister();
    _highFpsHandle = null;
  }
  _highFpsScheduler?.reset();
  _highFpsScheduler = null;
}

function ensureHighFpsWrapper() {
  if (_highFpsHandle?.isActive?.()) return;
  _highFpsHandle = null;
  if (!globalThis.PIXI?.Ticker?.prototype?.update) return;
  const scheduler = createHighFpsScheduler();
  const reg = wrapPathMethod("PIXI.Ticker.prototype.update", function (wrapped, ...args) {
    if (
      this === _activeTicker &&
      isFpsControlEnabled() &&
      PERF_CONFIG.perfMaxFps > 60 &&
      typeof this._lastFrame === "number" &&
      typeof this._minElapsedMS === "number"
    ) {
      return scheduler.step(this, wrapped, args[0]);
    }
    return wrapped(...args);
  }, { key: "fps:highFpsPacer", type: "MIXED", perfMode: "FAST" });
  if (reg) {
    _highFpsScheduler = scheduler;
    _highFpsHandle = reg;
  }
}

export function applyAdaptiveFps() {
  if (!isFpsControlEnabled()) {
    restoreTicker();
    releaseHighFpsWrapper();
    return;
  }
  const ticker = globalThis.canvas?.app?.ticker;
  const base = globalThis.canvas?.performance?.fps;
  if (!ticker || base === undefined) return;

  if (PERF_CONFIG.perfMaxFps > 60) {
    ensureHighFpsWrapper();
  } else if (_highFpsHandle) {
    releaseHighFpsWrapper();
    if (typeof ticker._lastFrame === "number" && typeof ticker.lastTime === "number") {
      ticker._lastFrame = ticker.lastTime;
    }
  }

  if (ticker !== _activeTicker) {
    restoreTicker();
    _activeTicker = ticker;
    const priority = globalThis.PIXI?.UPDATE_PRIORITY?.LOW ?? -25;
    try { ticker.add?.(onFrameCheck, undefined, priority); } catch {}
  }
  _baseFps = base;

  const adaptiveOn = Boolean(PERF_CONFIG.perfAdaptiveFps);
  const { target, limited } = computeAdaptiveFpsTarget({
    baseFps: base,
    maxFps: PERF_CONFIG.perfMaxFps,
    unfocusedFps: adaptiveOn ? PERF_CONFIG.perfUnfocusedFps : 0,
    idleFps: adaptiveOn ? PERF_CONFIG.perfIdleFps : 0,
    idleDelayMs: (PERF_CONFIG.perfIdleDelaySec || 5) * 1000,
    focused: _focused,
    idleForMs: performance.now() - _lastActivity
  });

  const prevLimited = _limited;
  _limited = limited;
  if (limited && !prevLimited) perfStats.fpsThrottleTransitions++;
  if (ticker.maxFPS !== target) ticker.maxFPS = target;
}

const onInput = () => {
  _lastActivity = performance.now();
  if (_limited) applyAdaptiveFps();
};

const onFocus = () => {
  _focused = true;
  _lastActivity = performance.now();
  applyAdaptiveFps();
};

const onBlur = () => {
  _focused = false;
  applyAdaptiveFps();
};

export function refreshAdaptiveFps() {
  _yieldLogged = false;
  applyAdaptiveFps();
}

export function installAdaptiveFpsEngine() {
  if (_installed) return;
  _installed = true;
  if (globalThis.game?.settings?.get?.("core", "noCanvas")) return;

  _focused = typeof document?.hasFocus === "function" ? document.hasFocus() : true;
  _lastActivity = performance.now();

  if (typeof globalThis.window?.addEventListener === "function") {
    for (const type of INPUT_EVENTS) {
      window.addEventListener(type, onInput, { passive: true, capture: true });
    }
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
  }

  _intervalId = setInterval(() => applyAdaptiveFps(), CHECK_INTERVAL_MS);

  Hooks.on("canvasReady", () => applyAdaptiveFps());
  Hooks.on("canvasTearDown", () => restoreTicker());

  applyAdaptiveFps();
}

export function teardownAdaptiveFps() {
  if (_intervalId !== null) {
    clearInterval(_intervalId);
    _intervalId = null;
  }
  if (typeof globalThis.window?.removeEventListener === "function") {
    for (const type of INPUT_EVENTS) {
      window.removeEventListener(type, onInput, { capture: true });
    }
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("blur", onBlur);
  }
  restoreTicker();
  releaseHighFpsWrapper();
  _installed = false;
}
