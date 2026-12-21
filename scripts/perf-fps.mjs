import { MODULE_ID } from "./utils.mjs";
import {
  PERF_CONFIG,
  isAgPerfCoreIdleFpsActive,
  wrapPathMethod
} from "./perf-patcher.mjs";

/**
 * Boundless Custom Max FPS Cap (Foundry VTT v14+).
 *  - Only active when `perfMaxFps > 0` (0 = follow Foundry's native FPS setting untouched).
 *  - Optional >60 FPS fractional frame pacing (up to 240 FPS) working around PIXI v7's integer
 *    `_lastFrame` rounding, wrapped cleanly via `libWrapper` on `PIXI.Ticker.prototype.update`.
 *  - Never lowers FPS while idle or unfocused.
 */

const FRAME_TOLERANCE_MS = 0.25;

let _installed = false;
let _activeTicker = null;
let _baseFps = 0;
let _yieldLogged = false;
let _highFpsScheduler = null;
let _highFpsHandle = null;
const _hookRegs = [];

/**
 * Compute target FPS ceiling given Foundry's core base limit and optional custom cap.
 * Never raises FPS above Foundry's core `baseFps` ceiling (0 means uncapped).
 */
export function computeMaxFpsTarget({
  baseFps = 0,
  maxFps = 0
} = {}) {
  const safeBase = Number.isFinite(baseFps) && baseFps > 0 ? baseFps : 0;
  const safeMax = Number.isFinite(maxFps) && maxFps > 0 ? Math.min(240, Math.round(maxFps)) : 0;
  return (safeMax && safeBase) ? Math.min(safeMax, safeBase) : (safeMax || safeBase);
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

function isCustomCapEnabled() {
  if (!PERF_CONFIG.perfEnabled) return false;
  if (!(Number(PERF_CONFIG.perfMaxFps) > 0)) return false;
  if (isAgPerfCoreIdleFpsActive()) {
    if (!_yieldLogged) {
      _yieldLogged = true;
      console.info(`${MODULE_ID} | AG Perf Core idleFpsLimiter detected; yielding custom FPS cap.`);
    }
    return false;
  }
  return true;
}

function restoreTicker() {
  const ticker = _activeTicker;
  if (ticker) {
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
      isCustomCapEnabled() &&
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

export function applyMaxFps() {
  if (!isCustomCapEnabled()) {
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
  }
  _baseFps = base;

  const target = computeMaxFpsTarget({
    baseFps: base,
    maxFps: PERF_CONFIG.perfMaxFps
  });
  if (ticker.maxFPS !== target) ticker.maxFPS = target;
}

export function refreshMaxFps() {
  _yieldLogged = false;
  applyMaxFps();
}

export function installMaxFpsEngine() {
  if (_installed) return;
  _installed = true;
  if (globalThis.game?.settings?.get?.("core", "noCanvas")) return;

  const bindHook = (name, fn) => {
    if (typeof globalThis.Hooks?.on !== "function") return;
    const id = Hooks.on(name, fn);
    _hookRegs.push([name, id ?? fn]);
  };
  bindHook("canvasReady", () => applyMaxFps());
  bindHook("canvasTearDown", () => restoreTicker());

  applyMaxFps();
}

export function teardownMaxFps() {
  while (_hookRegs.length) {
    const [name, ref] = _hookRegs.pop();
    try { globalThis.Hooks?.off?.(name, ref); } catch {}
  }
  restoreTicker();
  releaseHighFpsWrapper();
  _installed = false;
}
