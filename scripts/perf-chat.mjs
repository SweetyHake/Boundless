import { MODULE_ID } from "./utils.mjs";
import {
  PERF_CONFIG,
  perfStats,
  isChatlogPruneActive,
  wrapPathMethod
} from "./perf-patcher.mjs";

/**
 * Boundless Lazy Chat DOM Limiter (Foundry VTT v14+).
 *
 * Keeps only the latest N rendered messages in the ChatLog DOM while preserving
 * Foundry's private `#lastId` boundary via a hidden oldest-message anchor (`[hidden]`).
 * Supports scrolling back up to re-render older messages on demand, and restores
 * all unloaded messages cleanly when disabled.
 *
 * Automatically yields completely when `chatlog-prune` is active.
 * All ChatLog method hooks are registered strictly via `libWrapper`.
 */

const TRIM_DELAY_MS = 250;

function findMessageEl(log, messageId) {
  if (!log || !messageId) return null;
  const kids = log.children;
  if (!kids) return null;
  for (let i = 0; i < kids.length; i++) {
    if (kids[i]?.dataset?.messageId === messageId) return kids[i];
  }
  return null;
}

export class ChatLogLimiterState {
  unloaded = [];
  anchorId = null;

  #pending = null;
  #promotion = null;
  #destroyed = false;
  #restoreOnDestroy = false;
  #trimTimer = null;

  constructor(app, scroller, getConfig, deps = {}) {
    this.app = app;
    this.scroller = scroller;
    this.log = scroller.querySelector(".chat-log");
    this.getConfig = getConfig;
    this.deps = {
      getMessages: deps.getMessages ?? (() => globalThis.game?.messages),
      onUnloaded: deps.onUnloaded ?? ((n) => { perfStats.chatMessagesUnloaded += n; }),
      onRestored: deps.onRestored ?? ((n) => { perfStats.chatMessagesRestored += n; }),
      onError: deps.onError ?? ((err, id) => {
        if (typeof globalThis.Hooks?.onError === "function") {
          Hooks.onError("BoundlessLazyChat#render", err, { msg: `Chat message ${id} failed to render`, log: "error" });
        } else {
          console.error(`${MODULE_ID} | Lazy chat failed to render message ${id}:`, err);
        }
      })
    };

    this.onScroll = () => {
      if (this.app.isAtBottom) this.trimSoon();
    };
    this.scroller.addEventListener?.("scroll", this.onScroll, { passive: true });
  }

  get destroyed() {
    return this.#destroyed;
  }

  trimSoon() {
    if (this.#destroyed) return;
    if (this.#trimTimer !== null) clearTimeout(this.#trimTimer);
    this.#trimTimer = setTimeout(() => {
      this.#trimTimer = null;
      this.trim();
    }, TRIM_DELAY_MS);
  }

  destroy({ restore = false } = {}) {
    this.#destroyed = true;
    this.#restoreOnDestroy = restore;
    if (this.#trimTimer !== null) {
      clearTimeout(this.#trimTimer);
      this.#trimTimer = null;
    }
    this.scroller?.removeEventListener?.("scroll", this.onScroll);
    if (restore) return this.#restoreOnDisable();
    return null;
  }

  async handleRenderBatch(wrapped, size) {
    const cfg = this.getConfig();
    if (!cfg.enabled) return wrapped(size);
    if (cfg.loadOnScroll && this.unloaded.length) {
      return this.restore(size);
    }
    if (!cfg.loadOnScroll && this.#loaded().length >= cfg.keepMessages) {
      return;
    }
    return wrapped(size);
  }

  async handlePostOne(wrapped, message, options) {
    const result = await wrapped(message, options);
    if (!this.#destroyed && this.getConfig().enabled) this.trimSoon();
    return result;
  }

  async handleUpdateMessage(wrapped, message, options) {
    if (this.getConfig().enabled && message && this.#isUnloaded(message)) {
      if (message.visible) {
        this.#insertUnloaded(message.id);
      } else {
        this.#forget(message.id);
        if (!this.unloaded.length) {
          const anchor = this.#anchor();
          if (anchor) {
            if (typeof anchor.removeAttribute === "function") anchor.removeAttribute("hidden");
            anchor.hidden = false;
          }
        }
      }
      if (options?.notify && message.visible && typeof this.app.notify === "function") {
        try { this.app.notify(message); } catch {}
      }
      if (this.app.popout?.rendered) {
        await this.app.popout.updateMessage(message, { notify: false });
      }
      return;
    }
    return wrapped(message, options);
  }

  async handleDeleteMessage(wrapped, messageId, options = {}) {
    if (options?.deleteAll) {
      this.unloaded = [];
      this.anchorId = null;
      return wrapped(messageId, options);
    }
    if (this.#forget(messageId)) {
      if (!this.unloaded.length) {
        const anchor = this.#anchor();
        if (anchor) {
          if (typeof anchor.removeAttribute === "function") anchor.removeAttribute("hidden");
          anchor.hidden = false;
        }
      }
      this.app.popout?.deleteMessage?.(messageId, options);
      return;
    }
    if (messageId === this.anchorId) {
      if (this.unloaded.length) {
        this.#promotion ??= this.#promoteAnchor().finally(() => { this.#promotion = null; });
        await this.#promotion;
      } else {
        this.anchorId = null;
      }
    }
    return wrapped(messageId, options);
  }

  trim() {
    if (this.#destroyed || this.#pending || this.#promotion || !this.app.rendered || !this.log) return 0;
    const cfg = this.getConfig();
    if (!cfg.enabled) return 0;
    if (cfg.loadOnScroll && !this.app.isAtBottom) return 0;

    const keepMessages = Math.max(5, Number(cfg.keepMessages) || 30);
    const items = this.#items();
    // Whenever `unloaded` is empty, earlier `#doRenderBatch` calls may have prepended older
    // messages before the previous anchorId; always re-anchor to the actual oldest DOM item
    // so chronological ordering is never scrambled on subsequent trims.
    if (items.length && (!this.anchorId || !this.unloaded.length || !this.#anchor())) {
      this.anchorId = items[0].dataset.messageId;
    }

    const loaded = this.#loaded(items);
    const excess = loaded.length - keepMessages;
    if (excess <= 0) return 0;

    let removed = loaded.slice(0, excess);
    if (cfg.loadOnScroll && typeof this.scroller.getBoundingClientRect === "function") {
      const scrollerRect = this.scroller.getBoundingClientRect();
      // When the chat tab / sidebar is collapsed (`display: none`), rect dimensions are 0x0;
      // skip viewport intersection clipping so background combat trimming still operates.
      if (scrollerRect.height > 0 || scrollerRect.width > 0) {
        const edge = scrollerRect.top - (this.scroller.clientHeight || 0);
        const visibleIdx = removed.findIndex((li) => {
          if (typeof li.getBoundingClientRect !== "function") return false;
          return li.getBoundingClientRect().bottom >= edge;
        });
        if (visibleIdx >= 0) removed = removed.slice(0, visibleIdx);
      }
    }
    if (!removed.length) return 0;

    const messages = this.deps.getMessages();
    const isPopout = Boolean(this.app.isPopout);
    const pivot = loaded[removed.length] ?? null;

    this.#keepScroll(pivot, () => {
      for (const li of removed) {
        const id = li.dataset.messageId;
        if (!isPopout) {
          const message = messages?.get?.(id);
          if (message) message.logged = false;
        }
        this.unloaded.push(id);
        li.remove();
      }
      const anchor = this.#anchor();
      if (anchor) {
        if (typeof anchor.toggleAttribute === "function") anchor.toggleAttribute("hidden", true);
        else anchor.hidden = true;
      }
    });

    this.deps.onUnloaded(removed.length);
    return removed.length;
  }

  restore(size) {
    this.#pending ??= this.#restore(size).finally(() => { this.#pending = null; });
    return this.#pending;
  }

  async #restoreOnDisable() {
    try {
      await Promise.all([this.#pending, this.#promotion]);
    } finally {
      if (this.#canRestore()) await this.restore(Infinity);
    }
  }

  #canRestore() {
    if (!this.app.rendered || !this.log) return false;
    if (this.#destroyed && !this.#restoreOnDestroy) return false;
    const currentScroller = this.app.element?.querySelector?.(".chat-scroll");
    return !currentScroller || currentScroller === this.scroller;
  }

  async #restore(size) {
    if (!this.unloaded.length || !this.#canRestore()) return 0;
    const count = Math.min(size, this.unloaded.length);
    const ids = this.unloaded.splice(-count);
    const elements = await this.#render(ids);
    if (!this.#canRestore()) return 0;

    const anchor = this.#anchor();
    const first = anchor?.nextElementSibling ?? null;
    const messages = this.deps.getMessages();
    const isPopout = Boolean(this.app.isPopout);

    this.#keepScroll(first, () => {
      if (elements.length) {
        if (anchor) anchor.after(...elements);
        else this.log.prepend(...elements);
      }
      if (!isPopout) {
        for (const el of elements) {
          const msg = messages?.get?.(el.dataset.messageId);
          if (msg) msg.logged = true;
        }
      }
      if (!this.unloaded.length && anchor) {
        if (typeof anchor.removeAttribute === "function") anchor.removeAttribute("hidden");
        anchor.hidden = false;
      }
    });

    if (elements.length) this.deps.onRestored(elements.length);
    return elements.length;
  }

  async #render(ids) {
    const messages = this.deps.getMessages();
    const renderMessage = this.app.constructor?.renderMessage;
    if (typeof renderMessage !== "function") return [];

    const elements = [];
    for (const id of ids) {
      const msg = messages?.get?.(id);
      if (!msg?.visible) continue;
      try {
        const el = await renderMessage.call(this.app.constructor, msg);
        if (el) elements.push(el);
      } catch (err) {
        this.deps.onError(err, id);
      }
    }
    return elements.filter((li) => {
      const id = li?.dataset?.messageId;
      return Boolean(id && messages?.get?.(id)?.visible && !findMessageEl(this.log, id));
    });
  }

  async #promoteAnchor() {
    while (this.unloaded.length) {
      const nextIds = this.unloaded.splice(0, 1);
      const [element] = await this.#render(nextIds);
      if (!this.#canRestore()) return;
      const anchor = this.#anchor();
      if (!anchor) {
        this.anchorId = null;
        return;
      }
      if (!element) continue;
      element.hidden = this.unloaded.length > 0;
      if (element.hidden && typeof element.toggleAttribute === "function") {
        element.toggleAttribute("hidden", true);
      }
      anchor.after(element);
      this.anchorId = element.dataset.messageId;
      if (!this.app.isPopout) {
        const msg = this.deps.getMessages()?.get?.(this.anchorId);
        if (msg) msg.logged = true;
      }
      return;
    }
    this.anchorId = null;
  }

  #insertUnloaded(id) {
    if (this.unloaded.includes(id)) return;
    const contents = this.deps.getMessages()?.contents ?? [];
    const order = (mid) => contents.findIndex((m) => m.id === mid);
    const idx = order(id);
    const pos = this.unloaded.findIndex((other) => order(other) > idx);
    this.unloaded.splice(pos < 0 ? this.unloaded.length : pos, 0, id);
  }

  #isUnloaded(message) {
    if (!message?.id) return false;
    if (this.unloaded.includes(message.id)) return true;
    if (!this.unloaded.length || findMessageEl(this.log, message.id)) return false;
    const contents = this.deps.getMessages()?.contents ?? [];
    const idx = contents.findIndex((m) => m.id === message.id);
    if (idx < 0) return false;
    const anchorIdx = this.anchorId ? contents.findIndex((m) => m.id === this.anchorId) : -1;
    const first = contents.findIndex((m) => m.id === this.unloaded[0]);
    const last = contents.findIndex((m) => m.id === this.unloaded[this.unloaded.length - 1]);
    const lower = anchorIdx >= 0 ? anchorIdx : first;
    return lower >= 0 && last >= 0 && idx > lower && idx <= last;
  }

  #forget(id) {
    const idx = this.unloaded.indexOf(id);
    if (idx < 0) return false;
    this.unloaded.splice(idx, 1);
    return true;
  }

  #items() {
    const out = [];
    const kids = this.log?.children ?? [];
    for (let i = 0; i < kids.length; i++) {
      if (kids[i]?.dataset?.messageId) out.push(kids[i]);
    }
    return out;
  }

  #loaded(items = this.#items()) {
    return items.filter((li) => li.dataset.messageId !== this.anchorId);
  }

  #anchor() {
    return this.anchorId ? findMessageEl(this.log, this.anchorId) : null;
  }

  #keepScroll(element, mutate) {
    const hasRect = typeof element?.getBoundingClientRect === "function";
    const before = hasRect ? element.getBoundingClientRect().top : null;
    mutate();
    if (hasRect && element.isConnected && typeof this.scroller?.scrollTop === "number") {
      this.scroller.scrollTop += element.getBoundingClientRect().top - before;
    }
  }
}

let _installed = false;
let _wrappersRegistered = false;
const _states = new Map();
const _restoring = new WeakMap();

function getLazyChatConfig() {
  return {
    enabled: Boolean(PERF_CONFIG.perfEnabled && PERF_CONFIG.perfLazyChat && !isChatlogPruneActive()),
    keepMessages: Math.max(5, Number(PERF_CONFIG.perfLazyChatKeep) || 30),
    loadOnScroll: Boolean(PERF_CONFIG.perfLazyChatLoadOnScroll)
  };
}

function resolveChatLogPath() {
  const cfgChat = globalThis.CONFIG?.ui?.chat;
  const required = ["renderBatch", "postOne", "updateMessage", "deleteMessage"];
  if (cfgChat?.prototype && required.every((m) => typeof cfgChat.prototype[m] === "function")) {
    return "CONFIG.ui.chat";
  }
  const coreChat = globalThis.foundry?.applications?.sidebar?.tabs?.ChatLog;
  if (coreChat?.prototype && required.every((m) => typeof coreChat.prototype[m] === "function")) {
    return "foundry.applications.sidebar.tabs.ChatLog";
  }
  return null;
}

function registerChatWrappers() {
  if (_wrappersRegistered) return true;
  if (isChatlogPruneActive()) {
    console.info(`${MODULE_ID} | chatlog-prune detected; yielding Lazy Chat DOM limiter.`);
    return false;
  }
  const basePath = resolveChatLogPath();
  if (!basePath) return false;

  const registered = [];
  const tryWrap = (method, fn, opts) => {
    const path = `${basePath}.prototype.${method}`;
    const handle = wrapPathMethod(path, fn, { ...opts, key: `chat:${method}` });
    if (handle) registered.push(handle);
    return Boolean(handle);
  };

  const okBatch = tryWrap("renderBatch", function (wrapped, size) {
    const st = _states.get(this);
    if (!st) return wrapped(size);
    return st.handleRenderBatch(wrapped, size);
  }, { type: "MIXED" });

  const okPost = tryWrap("postOne", function (wrapped, message, options) {
    const st = _states.get(this);
    if (!st) return wrapped(message, options);
    return st.handlePostOne(wrapped, message, options);
  }, { type: "WRAPPER" });

  const okUpdate = tryWrap("updateMessage", function (wrapped, message, options) {
    const st = _states.get(this);
    if (!st) return wrapped(message, options);
    return st.handleUpdateMessage(wrapped, message, options);
  }, { type: "MIXED" });

  const okDelete = tryWrap("deleteMessage", function (wrapped, messageId, options) {
    const st = _states.get(this);
    if (!st) return wrapped(messageId, options);
    return st.handleDeleteMessage(wrapped, messageId, options);
  }, { type: "MIXED" });

  if (!(okBatch && okPost && okUpdate && okDelete)) {
    for (const handle of registered) handle.unregister();
    return false;
  }
  _wrappersRegistered = true;
  return true;
}

function attachChatApp(app) {
  if (!app?.rendered || !getLazyChatConfig().enabled) return;
  if (!registerChatWrappers()) return;

  const scroller = app.element?.querySelector?.(".chat-scroll");
  if (!scroller || _restoring.get(app) === scroller) return;
  if (!scroller.querySelector?.(".chat-log")) return;

  const existing = _states.get(app);
  if (existing?.scroller === scroller) {
    existing.trimSoon();
    return;
  }
  if (existing) detachChatApp(app, { restore: false });

  const state = new ChatLogLimiterState(app, scroller, getLazyChatConfig);
  _states.set(app, state);
  state.trimSoon();
}

function detachChatApp(app, { restore = false } = {}) {
  const state = _states.get(app);
  if (!state) return;
  _states.delete(app);
  const restored = state.destroy({ restore });
  if (!restored) return;

  _restoring.set(app, state.scroller);
  void Promise.resolve(restored)
    .catch((err) => console.error(`${MODULE_ID} | Lazy chat failed to restore messages:`, err))
    .finally(() => {
      if (_restoring.get(app) !== state.scroller) return;
      _restoring.delete(app);
      if (getLazyChatConfig().enabled && app.rendered) attachChatApp(app);
    });
}

function attachOpenChatLogs() {
  const chat = globalThis.ui?.chat;
  for (const app of [chat, chat?.popout]) {
    if (app?.rendered) attachChatApp(app);
  }
}

export function refreshLazyChatSettings() {
  if (!getLazyChatConfig().enabled) {
    for (const app of Array.from(_states.keys())) {
      detachChatApp(app, { restore: true });
    }
    return;
  }
  attachOpenChatLogs();
  for (const st of _states.values()) st.trimSoon();
}

export function installLazyChatEngine() {
  if (_installed) return;
  _installed = true;

  Hooks.on("renderChatLog", (app) => attachChatApp(app));
  Hooks.on("renderChatPopout", (app) => attachChatApp(app));
  Hooks.on("closeChatLog", (app) => detachChatApp(app, { restore: false }));
  Hooks.on("closeChatPopout", (app) => detachChatApp(app, { restore: false }));

  Hooks.once("ready", () => {
    if (isChatlogPruneActive()) {
      console.info(`${MODULE_ID} | chatlog-prune detected; yielding Lazy Chat DOM limiter.`);
      return;
    }
    if (getLazyChatConfig().enabled) {
      registerChatWrappers();
      attachOpenChatLogs();
    }
  });
}
