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

function getEffectiveKeepMessages(cfg) {
  const configured = Math.max(5, Number(cfg?.keepMessages) || 30);
  if (globalThis.game?.modules?.get?.("polyglot")?.active) {
    const batchSize = Number(globalThis.CONFIG?.ChatMessage?.batchSize) || 25;
    return Math.max(configured, batchSize);
  }
  return configured;
}

function findMessageEl(log, messageId) {
  if (!log || !messageId) return null;
  const kids = log.children;
  if (!kids) return null;
  for (let i = 0; i < kids.length; i++) {
    const el = kids[i];
    if (el?.dataset?.messageId === messageId && !el.classList?.contains?.("deleting")) return el;
  }
  return null;
}

export class ChatLogLimiterState {
  unloaded = [];
  anchorId = null;

  #olderUnloaded = [];
  #indexCacheSource = null;
  #indexCacheLen = -1;
  #indexCacheFirst = null;
  #indexCacheMid = null;
  #indexCacheLast = null;
  #indexCacheMap = null;
  #pending = null;
  #promotion = null;
  #olderFlush = null;
  #batch = null;
  #inFlightIds = new Set();
  #deletingIds = new Set();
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
    this.#invalidateIndexCache();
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
    if (this.#pending || this.#promotion || this.#olderFlush || this.#batch) {
      return this.#pending ?? this.#promotion ?? this.#olderFlush ?? this.#batch;
    }
    if (cfg.loadOnScroll && this.unloaded.length) {
      return this.restore(size);
    }
    let effectiveSize = size;
    if (!cfg.loadOnScroll) {
      const keep = getEffectiveKeepMessages(cfg);
      // When `unloaded` is empty, `anchor` is visible (not hidden), so count all non-deleting items
      const visibleCount = this.unloaded.length ? this.#loaded().length : this.#items().length;
      const missing = Math.max(0, keep - visibleCount);
      if (this.unloaded.length) {
        return missing > 0 ? this.restore(missing) : undefined;
      }
      if (missing <= 0) return;
      effectiveSize = Number.isFinite(Number(size)) ? Math.min(Number(size), missing) : missing;
    }
    const prom = Promise.resolve(wrapped(effectiveSize)).finally(() => {
      if (this.#batch === prom) this.#batch = null;
      if (!this.#destroyed && this.getConfig().enabled) this.trimSoon();
    });
    this.#batch = prom;
    return prom;
  }

  async handlePostOne(wrapped, message, options) {
    this.#invalidateIndexCache();
    const result = await wrapped(message, options);
    this.#invalidateIndexCache();
    if (!this.#destroyed && this.getConfig().enabled) this.trimSoon();
    return result;
  }

  async handleUpdateMessage(wrapped, message, options) {
    if (message && this.#inFlightIds.has(message.id)) {
      // Wait for in-flight #restore / #promoteAnchor / #olderFlush to finish mounting `message` so native
      // #updateMessage never appends out-of-order at the bottom or re-inserts an active anchor into unloaded.
      while (this.#inFlightIds.has(message.id) && (this.#pending || this.#promotion || this.#olderFlush)) {
        await Promise.all([this.#pending, this.#promotion, this.#olderFlush]);
      }
    }
    if (this.getConfig().enabled && message) {
      if (!message.visible && message.id === this.anchorId && typeof this.app.deleteMessage === "function") {
        // Public ChatLog#updateMessage calls private #deleteMessage directly for invisible messages,
        // bypassing our deleteMessage wrapper and skipping anchor promotion; route through deleteMessage instead.
        return this.app.deleteMessage(message.id);
      }
      if (this.#isUnloaded(message)) {
        if (message.visible) {
          this.#insertUnloaded(message.id);
        } else {
          this.#forget(message.id);
          if (!this.unloaded.length) {
            const anchor = this.#anchor();
            if (anchor) {
              if (typeof anchor.removeAttribute === "function") anchor.removeAttribute("hidden");
              anchor.hidden = false;
            } else {
              this.anchorId = this.#items()[0]?.dataset?.messageId ?? null;
            }
            await this.#flushOlderUnloadedIfReady();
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
      if (this.#isOlderThanHiddenAnchor(message)) {
        if (message.visible) {
          this.#insertOlderUnloaded(message.id);
          if (!this.app.isPopout) message.logged = false;
        } else {
          this.#forgetOlder(message.id);
        }
        if (options?.notify && message.visible && typeof this.app.notify === "function") {
          try { this.app.notify(message); } catch {}
        }
        if (this.app.popout?.rendered) {
          await this.app.popout.updateMessage(message, { notify: false });
        }
        return;
      }
      if (message.visible && message.id === this.anchorId && this.unloaded.length > 0) {
        const res = await wrapped(message, options);
        if (this.unloaded.length > 0 && this.anchorId === message.id) {
          const anchor = this.#anchor();
          if (anchor) {
            if (typeof anchor.toggleAttribute === "function") anchor.toggleAttribute("hidden", true);
            else anchor.hidden = true;
          }
        }
        return res;
      }
    }
    return wrapped(message, options);
  }

  async handleDeleteMessage(wrapped, messageId, options = {}) {
    this.#invalidateIndexCache();
    if (options?.deleteAll) {
      this.unloaded = [];
      this.#olderUnloaded = [];
      this.anchorId = null;
      return wrapped(messageId, options);
    }
    if (this.#forgetOlder(messageId)) {
      this.app.popout?.deleteMessage?.(messageId, options);
      return;
    }
    if (this.#forget(messageId)) {
      if (!this.unloaded.length) {
        const anchor = this.#anchor();
        if (anchor) {
          if (typeof anchor.removeAttribute === "function") anchor.removeAttribute("hidden");
          anchor.hidden = false;
        } else {
          this.anchorId = this.#items()[0]?.dataset?.messageId ?? null;
        }
        await this.#flushOlderUnloadedIfReady();
      }
      this.app.popout?.deleteMessage?.(messageId, options);
      return;
    }
    if (messageId === this.anchorId) {
      if (this.#pending) await this.#pending;
      if (messageId === this.anchorId) {
        if (this.unloaded.length) {
          this.#promotion ??= this.#promoteAnchor().finally(() => { this.#promotion = null; });
          await this.#promotion;
        } else {
          this.anchorId = null;
        }
      }
    }
    this.#deletingIds.add(messageId);
    let result;
    try {
      result = await wrapped(messageId, options);
    } finally {
      this.#deletingIds.delete(messageId);
    }
    if (!this.unloaded.length && this.#olderUnloaded.length) {
      if (!this.#anchor()) {
        this.anchorId = this.#items()[0]?.dataset?.messageId ?? null;
      }
      await this.#flushOlderUnloadedIfReady();
    }
    return result;
  }

  trim() {
    if (this.#destroyed || this.#pending || this.#promotion || this.#olderFlush || this.#batch || this.#deletingIds.size || !this.app.rendered || !this.log) return 0;
    const cfg = this.getConfig();
    if (!cfg.enabled) return 0;
    if (cfg.loadOnScroll && !this.app.isAtBottom) return 0;

    const keepMessages = getEffectiveKeepMessages(cfg);
    const items = this.#items();
    // Whenever `unloaded` is empty, earlier `#doRenderBatch` calls may have prepended older
    // messages before the previous anchorId; always re-anchor to the actual oldest DOM item
    // so chronological ordering is never scrambled on subsequent trims.
    // If `unloaded` is non-empty and its anchor disappeared, never re-anchor to a newer `items[0]`
    // (which would insert older unloaded messages AFTER `items[0]` on restore); clear anchorId so restore prepends cleanly.
    if (!this.unloaded.length) {
      this.anchorId = items.length ? items[0].dataset.messageId : null;
    } else if (!this.#anchor()) {
      this.anchorId = null;
      return 0;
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
    if (this.#promotion) {
      return this.#promotion.then(() => this.restore(size));
    }
    this.#pending ??= this.#restore(size).finally(() => { this.#pending = null; });
    return this.#pending;
  }

  async #restoreOnDisable() {
    while (this.#canRestore() && (this.#pending || this.#promotion || this.#olderFlush || this.#batch || this.unloaded.length || this.#olderUnloaded.length)) {
      if (this.#pending || this.#promotion || this.#olderFlush || this.#batch) {
        await Promise.all([this.#pending, this.#promotion, this.#olderFlush, this.#batch]);
        continue;
      }
      if (this.unloaded.length) {
        await this.restore(Infinity);
      } else if (this.#olderUnloaded.length) {
        await this.#flushOlderUnloadedIfReady();
      } else {
        break;
      }
    }
  }

  #canRestore() {
    if (!this.app.rendered || !this.log) return false;
    if (this.#destroyed && !this.#restoreOnDestroy) return false;
    const currentScroller = this.app.element?.querySelector?.(".chat-scroll");
    return !currentScroller || currentScroller === this.scroller;
  }

  async #restore(size) {
    while (this.#promotion) await this.#promotion;
    if (!this.unloaded.length || !this.#canRestore()) return 0;
    const count = Math.min(size, this.unloaded.length);
    const ids = this.unloaded.splice(-count);
    for (const id of ids) this.#inFlightIds.add(id);
    try {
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

      if (!this.unloaded.length && this.#olderUnloaded.length) {
        await this.#flushOlderUnloadedIfReady();
      }

      if (elements.length) this.deps.onRestored(elements.length);
      return elements.length;
    } finally {
      for (const id of ids) this.#inFlightIds.delete(id);
    }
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
      const nextId = nextIds[0];
      this.#inFlightIds.add(nextId);
      try {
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
      } finally {
        this.#inFlightIds.delete(nextId);
      }
    }
    this.anchorId = null;
  }

  #invalidateIndexCache() {
    this.#indexCacheSource = null;
    this.#indexCacheLen = -1;
    this.#indexCacheFirst = null;
    this.#indexCacheMid = null;
    this.#indexCacheLast = null;
    this.#indexCacheMap = null;
  }

  #getIndexMap(messages, probeId = null, knownContents = null) {
    if (!knownContents && messages && typeof messages.keys === "function" && typeof messages.size === "number") {
      const len = messages.size;
      const first = len > 0 ? (messages.keys().next().value ?? null) : null;
      const mapHit = this.#indexCacheMap
        && this.#indexCacheSource === messages
        && this.#indexCacheLen === len
        && this.#indexCacheFirst === first
        && (len === 0 || (
          (this.#indexCacheLast == null || messages.has(this.#indexCacheLast)) &&
          (this.#indexCacheMid == null || messages.has(this.#indexCacheMid))
        ))
        && (probeId == null || (messages.has(probeId) === this.#indexCacheMap.has(probeId)));
      if (mapHit) return this.#indexCacheMap;

      const map = new Map();
      const midIdx = len >> 1;
      let i = 0;
      let mid = null;
      let last = null;
      for (const id of messages.keys()) {
        if (id !== undefined) {
          map.set(id, i);
          if (i === midIdx) mid = id;
          last = id;
        }
        i++;
      }
      this.#indexCacheSource = messages;
      this.#indexCacheLen = len;
      this.#indexCacheFirst = first;
      this.#indexCacheMid = mid;
      this.#indexCacheLast = last;
      this.#indexCacheMap = map;
      return map;
    }

    const contents = knownContents ?? (Array.isArray(messages) ? messages : (messages?.contents ?? []));
    const sourceKey = messages ?? contents;
    const len = contents?.length ?? 0;
    const first = len > 0 ? (contents[0]?.id ?? null) : null;
    const mid = len > 0 ? (contents[len >> 1]?.id ?? null) : null;
    const last = len > 0 ? (contents[len - 1]?.id ?? null) : null;
    let probeValid = true;
    if (probeId != null && this.#indexCacheMap) {
      const cachedIdx = this.#indexCacheMap.get(probeId);
      if (cachedIdx !== undefined) {
        probeValid = contents[cachedIdx]?.id === probeId;
      } else if (typeof messages?.get === "function") {
        probeValid = !messages.get(probeId);
      }
    }
    if (
      this.#indexCacheMap &&
      this.#indexCacheSource === sourceKey &&
      this.#indexCacheLen === len &&
      this.#indexCacheFirst === first &&
      this.#indexCacheMid === mid &&
      this.#indexCacheLast === last &&
      probeValid
    ) {
      return this.#indexCacheMap;
    }
    const map = new Map();
    for (let i = 0; i < len; i++) {
      const id = contents[i]?.id;
      if (id !== undefined) map.set(id, i);
    }
    this.#indexCacheSource = sourceKey;
    this.#indexCacheLen = len;
    this.#indexCacheFirst = first;
    this.#indexCacheMid = mid;
    this.#indexCacheLast = last;
    this.#indexCacheMap = map;
    return map;
  }

  #insertUnloaded(id) {
    if (this.unloaded.includes(id)) return;
    const indexMap = this.#getIndexMap(this.deps.getMessages(), id);
    const idx = indexMap.get(id) ?? -1;
    const pos = this.unloaded.findIndex((other) => (indexMap.get(other) ?? -1) > idx);
    this.unloaded.splice(pos < 0 ? this.unloaded.length : pos, 0, id);
  }

  #isUnloaded(message) {
    if (!message?.id) return false;
    if (this.unloaded.includes(message.id)) return true;
    if (!this.unloaded.length || findMessageEl(this.log, message.id)) return false;
    const indexMap = this.#getIndexMap(this.deps.getMessages(), message.id);
    const idx = indexMap.get(message.id) ?? -1;
    if (idx < 0) return false;
    const anchorIdx = this.anchorId ? (indexMap.get(this.anchorId) ?? -1) : -1;
    const first = indexMap.get(this.unloaded[0]) ?? -1;
    const last = indexMap.get(this.unloaded[this.unloaded.length - 1]) ?? -1;
    const lower = anchorIdx >= 0 ? anchorIdx : first;
    return lower >= 0 && last >= 0 && idx > lower && idx <= last;
  }

  #insertOlderUnloaded(id) {
    if (this.#olderUnloaded.includes(id)) return;
    const indexMap = this.#getIndexMap(this.deps.getMessages(), id);
    const idx = indexMap.get(id) ?? -1;
    const pos = this.#olderUnloaded.findIndex((other) => (indexMap.get(other) ?? -1) > idx);
    this.#olderUnloaded.splice(pos < 0 ? this.#olderUnloaded.length : pos, 0, id);
  }

  #forgetOlder(id) {
    const idx = this.#olderUnloaded.indexOf(id);
    if (idx < 0) return false;
    this.#olderUnloaded.splice(idx, 1);
    return true;
  }

  #isOlderThanHiddenAnchor(message) {
    if (!message?.id || !this.unloaded.length || !this.anchorId) return false;
    if (this.#olderUnloaded.includes(message.id)) return true;
    if (findMessageEl(this.log, message.id)) return false;
    const indexMap = this.#getIndexMap(this.deps.getMessages(), message.id);
    const idx = indexMap.get(message.id) ?? -1;
    const anchorIdx = indexMap.get(this.anchorId) ?? -1;
    return idx >= 0 && anchorIdx >= 0 && idx < anchorIdx;
  }

  async #flushOlderUnloadedIfReady() {
    if (this.unloaded.length || !this.#olderUnloaded.length || !this.#canRestore()) return;
    if (this.#olderFlush) return this.#olderFlush;
    const findInsertBounds = (items, indexMap, msgIdx) => {
      let prevEl = null;
      let nextEl = null;
      let nextIdx = -1;
      for (let k = 0; k < items.length; k++) {
        const itemEl = items[k];
        const itemIdx = indexMap.get(itemEl.dataset.messageId) ?? -1;
        if (itemIdx < 0) continue;
        if (itemIdx < msgIdx) {
          prevEl = itemEl;
        } else if (itemIdx > msgIdx) {
          nextEl = itemEl;
          nextIdx = itemIdx;
          break;
        }
      }
      return { prevEl, nextEl, nextIdx };
    };
    const prom = (async () => {
      while (!this.unloaded.length && this.#olderUnloaded.length && this.#canRestore()) {
        const pending = this.#olderUnloaded.splice(0);
        const isPopout = Boolean(this.app.isPopout);
        const addedInFlight = [];
        for (let k = 0; k < pending.length; k++) {
          const pid = pending[k];
          if (!this.#inFlightIds.has(pid)) {
            this.#inFlightIds.add(pid);
            addedInFlight.push(pid);
          }
        }
        try {
          // Process from newest to oldest so consecutive revealed messages directly before `anchor`
          // mount cleanly via `before(el)` without jumping over still-unfetched older batches.
          for (let i = pending.length - 1; i >= 0; i--) {
            if (!this.#canRestore()) {
              const remaining = pending.slice(0, i + 1);
              if (remaining.length) this.#olderUnloaded.unshift(...remaining);
              return;
            }
            const id = pending[i];
            if (this.#deletingIds.has(id) || findMessageEl(this.log, id)) continue;
            const messages = this.deps.getMessages();
            const contents = messages?.contents ?? [];
            const msg = messages?.get?.(id);
            if (!msg?.visible) continue;
            const indexMap = this.#getIndexMap(messages, id, contents);
            const msgIdx = indexMap.get(id) ?? -1;
            if (msgIdx < 0) continue;
            const items = this.#items();
            const { prevEl, nextEl, nextIdx } = findInsertBounds(items, indexMap, msgIdx);
            if (!prevEl) {
              const upperIdx = nextEl ? nextIdx : contents.length;
              let hasGap = false;
              for (let j = msgIdx + 1; j < upperIdx; j++) {
                if (contents[j]?.visible && !findMessageEl(this.log, contents[j].id)) {
                  hasGap = true;
                  break;
                }
              }
              if (hasGap) {
                if (!isPopout) msg.logged = false;
                continue;
              }
            }
            const rendered = await this.#render([id]);
            const el = rendered[0] ?? null;
            if (!this.#canRestore()) {
              const remaining = pending.slice(0, i + 1);
              if (remaining.length) this.#olderUnloaded.unshift(...remaining);
              return;
            }
            if (!el || this.#deletingIds.has(id) || findMessageEl(this.log, id)) continue;
            const liveMessages = this.deps.getMessages();
            const liveMsg = liveMessages?.get?.(id);
            if (!liveMsg?.visible) continue;
            const liveContents = liveMessages?.contents ?? [];
            const liveIndexMap = this.#getIndexMap(liveMessages, id, liveContents);
            const liveMsgIdx = liveIndexMap.get(id) ?? -1;
            if (liveMsgIdx < 0) continue;
            const liveItems = this.#items();
            const liveBounds = findInsertBounds(liveItems, liveIndexMap, liveMsgIdx);
            if (liveBounds.nextEl) {
              if (!liveBounds.prevEl) {
                let liveHasGap = false;
                for (let j = liveMsgIdx + 1; j < liveBounds.nextIdx; j++) {
                  if (liveContents[j]?.visible && !findMessageEl(this.log, liveContents[j].id)) {
                    liveHasGap = true;
                    break;
                  }
                }
                if (liveHasGap) {
                  if (!isPopout) liveMsg.logged = false;
                  continue;
                }
              }
              this.#keepScroll(liveBounds.nextEl, () => {
                if (typeof liveBounds.nextEl.before === "function") liveBounds.nextEl.before(el);
                else this.log.prepend(el);
                if (!liveBounds.prevEl) this.anchorId = id;
                else if (!this.#anchor()) this.anchorId = liveItems[0]?.dataset?.messageId ?? liveBounds.prevEl.dataset.messageId;
                if (!isPopout) liveMsg.logged = true;
              });
            } else if (liveBounds.prevEl) {
              this.#keepScroll(null, () => {
                if (typeof liveBounds.prevEl.after === "function") liveBounds.prevEl.after(el);
                else this.log.append(el);
                if (!this.#anchor()) this.anchorId = liveItems[0]?.dataset?.messageId ?? liveBounds.prevEl.dataset.messageId;
                if (!isPopout) liveMsg.logged = true;
              });
            } else {
              this.#keepScroll(null, () => {
                this.log.prepend(el);
                this.anchorId = id;
                if (!isPopout) liveMsg.logged = true;
              });
            }
          }
        } finally {
          for (let k = 0; k < addedInFlight.length; k++) {
            this.#inFlightIds.delete(addedInFlight[k]);
          }
        }
      }
    })().finally(() => {
      if (this.#olderFlush === prom) this.#olderFlush = null;
    });
    this.#olderFlush = prom;
    return prom;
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
      const el = kids[i];
      const id = el?.dataset?.messageId;
      if (id && !el.classList?.contains?.("deleting") && !this.#deletingIds.has(id)) out.push(el);
    }
    return out;
  }

  #loaded(items = this.#items()) {
    if (!this.anchorId) return items;
    const anchorIdx = items.findIndex((li) => li.dataset.messageId === this.anchorId);
    if (anchorIdx < 0) return items;
    // Strictly slice after the anchor so any older message revealed before `anchor`
    // is never pushed to the tail of `this.unloaded` and re-inserted after newer messages.
    return items.slice(anchorIdx + 1);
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
  const cfg = {
    enabled: Boolean(PERF_CONFIG.perfEnabled && PERF_CONFIG.perfLazyChat && !isChatlogPruneActive()),
    keepMessages: Math.max(5, Number(PERF_CONFIG.perfLazyChatKeep) || 30),
    loadOnScroll: Boolean(PERF_CONFIG.perfLazyChatLoadOnScroll)
  };
  cfg.keepMessages = getEffectiveKeepMessages(cfg);
  return cfg;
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
