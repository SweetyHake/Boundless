import { PERF_CONFIG } from "./perf-patcher.mjs";

/**
 * Boundless UI & Window Performance Optimizer (Foundry VTT v14+).
 *  1. Window drag & resize optimization: disables hit-testing on `.window-content` and hints `will-change: transform`
 *     during active drag/resize gestures (plus `content-visibility: hidden` when low-spec UI mode is enabled).
 *  2. Optional reduced UI effects mode: 0.01ms CSS animations/transitions (keeping spinners & `*end` events intact),
 *     and lightweight Tidy 5e styling (drops expensive per-card drop-shadows and `transition: all`).
 */

const DRAG_CLASS = "boundless-dragging";
const RESIZE_CLASS = "boundless-resizing";
const HIDE_CLASS = "boundless-hide-content";
const REDUCE_EFFECTS_CLASS = "boundless-reduce-ui-effects";

const HEADER_SELECTOR = ".window-header";
const RESIZE_SELECTOR = ".window-resize-handle, .window-resizable-handle, .resize-handle";
const APP_SELECTOR = ".application, .app, .window-app, .dialog";
const INTERACTIVE_HEADER_SELECTOR = "button, a, [data-action], input, select";
const SAFETY_TIMEOUT_MS = 5000;

export function createWindowDragOptimizer({
  doc = globalThis.document,
  win = globalThis.window,
  isEnabled = () => Boolean(PERF_CONFIG.perfEnabled && PERF_CONFIG.perfDragResize),
  shouldHideContent = () => Boolean(PERF_CONFIG.perfEnabled && PERF_CONFIG.perfReduceUiEffects),
  safetyTimeoutMs = SAFETY_TIMEOUT_MS
} = {}) {
  const activeGestures = new Set();
  let attached = false;

  const onPointerDown = (event) => {
    if (!isEnabled()) return;
    if (event?.button !== undefined && event.button !== 0) return;
    const target = event?.target;
    if (!target || typeof target.closest !== "function") return;

    const header = target.closest(HEADER_SELECTOR);
    const resize = header ? null : target.closest(RESIZE_SELECTOR);
    if (!header && !resize) return;

    if (header && target.closest(INTERACTIVE_HEADER_SELECTOR)) return;

    const app = (header ?? resize).closest(APP_SELECTOR);
    if (!app?.classList) return;

    const classes = [header ? DRAG_CLASS : RESIZE_CLASS];
    if (shouldHideContent()) classes.push(HIDE_CLASS);
    app.classList.add(...classes);

    let timerId = null;
    const finish = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      app.classList.remove(...classes);
      doc?.removeEventListener?.("pointerup", finish, true);
      doc?.removeEventListener?.("pointercancel", finish, true);
      win?.removeEventListener?.("blur", finish);
      activeGestures.delete(finish);
    };

    doc?.addEventListener?.("pointerup", finish, true);
    doc?.addEventListener?.("pointercancel", finish, true);
    win?.addEventListener?.("blur", finish);
    timerId = setTimeout(finish, safetyTimeoutMs);
    activeGestures.add(finish);
  };

  return {
    attach() {
      if (attached || typeof doc?.addEventListener !== "function") return;
      attached = true;
      doc.addEventListener("pointerdown", onPointerDown, true);
    },
    clearAll() {
      for (const finish of Array.from(activeGestures)) finish();
      if (typeof doc?.querySelectorAll === "function") {
        doc.querySelectorAll(`.${DRAG_CLASS}, .${RESIZE_CLASS}`).forEach((el) => {
          el.classList.remove(DRAG_CLASS, RESIZE_CLASS, HIDE_CLASS);
        });
      }
    },
    detach() {
      this.clearAll();
      if (attached && typeof doc?.removeEventListener === "function") {
        doc.removeEventListener("pointerdown", onPointerDown, true);
      }
      attached = false;
    },
    onPointerDown,
    activeCount: () => activeGestures.size
  };
}

let _uiInstalled = false;
let _dragOptimizer = null;

export function applyUiPerfClasses() {
  if (typeof document === "undefined" || !document.body) return;
  const reduceEffects = Boolean(PERF_CONFIG.perfEnabled && PERF_CONFIG.perfReduceUiEffects);
  document.body.classList.toggle(REDUCE_EFFECTS_CLASS, reduceEffects);
}

export function refreshUiPerfSettings() {
  applyUiPerfClasses();
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfDragResize) {
    _dragOptimizer?.clearAll();
  }
}

export function installUiPerfEngine() {
  if (_uiInstalled) return;
  _uiInstalled = true;

  applyUiPerfClasses();
  _dragOptimizer = createWindowDragOptimizer();
  _dragOptimizer.attach();

  Hooks.once("ready", () => {
    applyUiPerfClasses();
  });
}
