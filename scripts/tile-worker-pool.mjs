/**
 * Boundless — Priority Web Worker Pool for Off-Main-Thread Tile Decoding (`createImageBitmap`)
 * - Runs 2..4 dedicated decoder workers (auto-sized from `navigator.hardwareConcurrency`)
 * - Priority queue: 0 = pinned/core, 1 = visible tiles/overlays, 2 = background prewarm
 * - Zero-copy `ImageBitmap` transfer + in-flight `AbortController` cancellation for stale tiles
 * - Automatic fallback detection for non-raster URLs (SVG/video) or unsupported environments
 */

import { resolveFoundryRoute } from "./utils.mjs";

const RASTER_EXT_RE = /^[^?#]+\.(webp|png|jpe?g|avif|bmp|gif)([?#].*)?$/i;
const MAX_INFLIGHT_PER_WORKER = 2;
const MAX_RESPAWNS_PER_SLOT = 3;

export function isWorkerDecodableUrl(src) {
  if (!src || typeof src !== "string") return false;
  if (src.startsWith("data:") || src.startsWith("blob:")) return false;
  return RASTER_EXT_RE.test(src);
}

function resolveAbsoluteUrl(src) {
  const routed = resolveFoundryRoute(src);
  try {
    const base = typeof document !== "undefined" && document.baseURI
      ? document.baseURI
      : (typeof location !== "undefined" ? location.href : undefined);
    return base ? new URL(routed, base).href : routed;
  } catch {
    return routed;
  }
}

export class TileWorkerPool {
  constructor({ poolSize, workerFactory, idleTimeoutMs } = {}) {
    const hw = typeof navigator !== "undefined" ? (navigator.hardwareConcurrency || 4) : 4;
    this.poolSize = Math.max(1, Math.min(4, poolSize ?? Math.max(2, Math.floor(hw / 2))));
    this._workerFactory = workerFactory || null;
    this.idleTimeoutMs = idleTimeoutMs !== undefined ? Math.max(0, Number(idleTimeoutMs) || 0) : (workerFactory ? 0 : 30000);
    this._idleTimer = null;
    this._workers = [];
    this._workerLoad = [];
    this._respawnCounts = [];
    this._workerUrl = null;
    this._initialized = false;
    this._supported = null;

    this._nextId = 1;
    /** @type {Array<{ id: number, src: string, url: string, priority: number, resolve: Function, reject: Function }>} */
    this._queue = [];
    /** @type {Map<number, { src: string, workerIdx: number, priority: number, resolve: Function, reject: Function }>} */
    this._active = new Map();
    /** @type {Map<string, Set<number>>} src -> Set<jobId> */
    this._jobsBySrc = new Map();

    // Telemetry
    this.stats = {
      workerDecoded: 0,
      fallbackDecoded: 0,
      aborted: 0,
      errors: 0,
      totalDecodeMs: 0
    };
  }

  isSupported() {
    if (this._supported !== null) return this._supported;
    if (this._workerFactory) {
      this._supported = true;
      return true;
    }
    this._supported = (
      typeof Worker === "function" &&
      typeof createImageBitmap === "function" &&
      typeof fetch === "function"
    );
    return this._supported;
  }

  _canRespawnAny() {
    if (!this._initialized || !this._workers.length) return false;
    for (let i = 0; i < this._workers.length; i++) {
      if (!this._workers[i] && (this._respawnCounts[i] || 0) < MAX_RESPAWNS_PER_SLOT) return true;
    }
    return false;
  }

  _spawnWorkerSlot(idx) {
    try {
      const w = this._workerFactory
        ? this._workerFactory(idx)
        : new Worker(this._workerUrl, { type: "module" });
      w.onmessage = (ev) => {
        if (this._workers[idx] !== w) {
          try { ev?.data?.bitmap?.close?.(); } catch {}
          return;
        }
        this._onWorkerMessage(idx, ev);
      };
      w.onerror = (err) => {
        if (this._workers[idx] !== w) return;
        this._onWorkerError(idx, err);
      };
      w.onmessageerror = (err) => {
        if (this._workers[idx] !== w) return;
        this._onWorkerError(idx, err);
      };
      this._workers[idx] = w;
      this._workerLoad[idx] = 0;
      return true;
    } catch (err) {
      console.warn("boundless | Failed to spawn tile decoder worker:", err);
      return false;
    }
  }

  _ensureWorkers() {
    if (this._initialized) {
      const hasAlive = this._workers.some(Boolean);
      const now = performance.now();
      // Respawn dead slots immediately if none are alive, or after a 2s cooldown when healthy workers can absorb traffic
      this._respawnAfterMs ??= [];
      for (let i = 0; i < this._workers.length; i++) {
        if (!this._workers[i] && (this._respawnCounts[i] || 0) < MAX_RESPAWNS_PER_SLOT) {
          if (hasAlive && now < (this._respawnAfterMs[i] || 0)) continue;
          this._respawnCounts[i] = (this._respawnCounts[i] || 0) + 1;
          this._spawnWorkerSlot(i);
        }
      }
      if (this._workers.some(Boolean)) {
        this._supported = true;
        return true;
      }
      this._supported = false;
      return false;
    }
    this._initialized = true;
    if (!this.isSupported()) return false;

    this._workerUrl = this._workerFactory
      ? null
      : new URL("./tile-decode.worker.mjs", import.meta.url);

    for (let i = 0; i < this.poolSize; i++) {
      this._respawnCounts[i] = 0;
      if (!this._spawnWorkerSlot(i)) break;
    }

    if (this._workers.filter(Boolean).length === 0) {
      this._supported = false;
      return false;
    }
    return true;
  }

  _trackSrc(src, id) {
    let set = this._jobsBySrc.get(src);
    if (!set) {
      set = new Set();
      this._jobsBySrc.set(src, set);
    }
    set.add(id);
  }

  _untrackSrc(src, id) {
    const set = this._jobsBySrc.get(src);
    if (!set) return;
    set.delete(id);
    if (set.size === 0) this._jobsBySrc.delete(src);
  }

  /**
   * Decode an image URL into an `ImageBitmap` off the main thread.
   * Resolves to `ImageBitmap` or rejects with `{ aborted: true }` / Error.
   */
  _clearIdleTimer() {
    if (this._idleTimer != null) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _scheduleIdleShutdown() {
    if (this.idleTimeoutMs <= 0 || this._active.size > 0 || this._queue.length > 0) return;
    if (!this._initialized || !this._workers.some(Boolean)) return;
    this._clearIdleTimer();
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      if (this._active.size > 0 || this._queue.length > 0) return;
      for (const w of this._workers) {
        if (!w) continue;
        try { w.onmessage = null; w.onerror = null; w.onmessageerror = null; } catch {}
        try { w.terminate?.(); } catch {}
      }
      this._workers = [];
      this._workerLoad = [];
      this._respawnCounts = [];
      this._initialized = false;
    }, this.idleTimeoutMs);
  }

  decode(src, { priority = 1, premultiply = true, maxDim = 0 } = {}) {
    this._clearIdleTimer();
    if (!isWorkerDecodableUrl(src) || !this._ensureWorkers()) {
      return Promise.reject(new Error("worker_unsupported"));
    }

    const id = this._nextId++;
    const url = resolveAbsoluteUrl(src);
    this._trackSrc(src, id);

    return new Promise((resolve, reject) => {
      const job = { id, src, url, priority, premultiply, maxDim, resolve, reject };
      // Insert in priority order (smaller priority number = higher urgency)
      let insertAt = this._queue.length;
      for (let i = 0; i < this._queue.length; i++) {
        if (priority < this._queue[i].priority) {
          insertAt = i;
          break;
        }
      }
      this._queue.splice(insertAt, 0, job);
      // Cap queue depth to avoid unbounded RAM growth during rapid camera sweeps
      while (this._queue.length > 256) {
        const dropped = this._queue.pop();
        if (dropped) {
          this._untrackSrc(dropped.src, dropped.id);
          this.stats.aborted++;
          const err = new Error("aborted");
          err.aborted = true;
          dropped.reject(err);
        }
      }
      this._dispatch();
    });
  }

  /**
   * Raise priority of a queued or in-flight job (e.g. if a prewarm tile suddenly enters the viewport).
   */
  boost(src, newPriority = 0) {
    const ids = this._jobsBySrc.get(src);
    if (!ids?.size) return;
    let moved = false;
    for (const job of this._queue) {
      if (ids.has(job.id) && newPriority < job.priority) {
        job.priority = newPriority;
        moved = true;
      }
    }
    for (const id of ids) {
      const act = this._active.get(id);
      if (act && newPriority < act.priority) {
        act.priority = newPriority;
      }
    }
    if (moved) {
      this._queue.sort((a, b) => a.priority - b.priority);
    }
  }

  _cancelById(id) {
    const qIdx = this._queue.findIndex(j => j.id === id);
    if (qIdx !== -1) {
      const [job] = this._queue.splice(qIdx, 1);
      this._untrackSrc(job.src, id);
      this.stats.aborted++;
      const err = new Error("aborted");
      err.aborted = true;
      job.reject(err);
      return job.src;
    }

    const act = this._active.get(id);
    if (act) {
      this._active.delete(id);
      this._untrackSrc(act.src, id);
      this._workerLoad[act.workerIdx] = Math.max(0, (this._workerLoad[act.workerIdx] || 1) - 1);
      try {
        this._workers[act.workerIdx]?.postMessage({ type: "cancel", id });
      } catch {}
      this.stats.aborted++;
      const err = new Error("aborted");
      err.aborted = true;
      act.reject(err);
      return act.src;
    }
    return null;
  }

  /**
   * Cancel any pending or in-flight decode for `src`.
   */
  cancel(src) {
    const ids = this._jobsBySrc.get(src);
    if (!ids?.size) return 0;
    let cancelled = 0;

    for (const id of Array.from(ids)) {
      if (this._cancelById(id) !== null) cancelled++;
    }

    if (cancelled > 0) this._dispatch();
    return cancelled;
  }

  /**
   * Cancel queued/in-flight jobs whose priority >= minPriority (e.g. drop stale prewarm jobs with priority 2).
   * Returns a Set of cancelled `src` URLs (excluding any URLs in `excludeSrcSet`).
   */
  cancelAtOrBelowPriority(minPriority = 2, excludeSrcSet = null) {
    const cancelledSrcs = new Set();
    // Single O(N) filter pass over queued jobs
    if (this._queue.length > 0) {
      const kept = [];
      for (let i = 0; i < this._queue.length; i++) {
        const job = this._queue[i];
        if (job.priority >= minPriority && !excludeSrcSet?.has?.(job.src)) {
          this._untrackSrc(job.src, job.id);
          this.stats.aborted++;
          cancelledSrcs.add(job.src);
          const err = new Error("aborted");
          err.aborted = true;
          job.reject(err);
        } else {
          kept.push(job);
        }
      }
      this._queue = kept;
    }
    for (const [id, act] of Array.from(this._active.entries())) {
      if (act.priority >= minPriority && !excludeSrcSet?.has?.(act.src)) {
        const src = this._cancelById(id);
        if (src !== null) cancelledSrcs.add(src);
      }
    }
    if (cancelledSrcs.size > 0) this._dispatch();
    return cancelledSrcs;
  }

  cancelAll() {
    let total = 0;
    // Drain queued jobs in O(N) WITHOUT calling _dispatch() so queued items are never sent to workers just to be aborted
    const queued = this._queue;
    this._queue = [];
    for (let i = 0; i < queued.length; i++) {
      const job = queued[i];
      this._untrackSrc(job.src, job.id);
      this.stats.aborted++;
      total++;
      const err = new Error("aborted");
      err.aborted = true;
      job.reject(err);
    }
    for (const id of Array.from(this._active.keys())) {
      if (this._cancelById(id) !== null) total++;
    }
    this._scheduleIdleShutdown();
    return total;
  }

  _dispatch() {
    while (this._queue.length > 0 && this._workers.length > 0) {
      // Pick least-loaded alive worker under MAX_INFLIGHT_PER_WORKER
      let bestIdx = -1;
      let bestLoad = MAX_INFLIGHT_PER_WORKER;
      let anyAlive = false;
      for (let i = 0; i < this._workers.length; i++) {
        if (!this._workers[i]) continue;
        anyAlive = true;
        if (this._workerLoad[i] < bestLoad) {
          bestLoad = this._workerLoad[i];
          bestIdx = i;
        }
      }
      if (!anyAlive) {
        if (this._canRespawnAny() && !this._respawnAttemptedInDispatch) {
          this._respawnAttemptedInDispatch = true;
          try {
            this._ensureWorkers();
          } finally {
            this._respawnAttemptedInDispatch = false;
          }
          if (this._workers.some(Boolean)) continue;
        }
        if (!this._canRespawnAny()) this._supported = false;
        while (this._queue.length > 0) {
          const job = this._queue.shift();
          this._untrackSrc(job.src, job.id);
          this.stats.errors++;
          job.reject(new Error("no_alive_workers"));
        }
        break;
      }
      if (bestIdx === -1) break;

      const job = this._queue.shift();
      this._workerLoad[bestIdx]++;
      this._active.set(job.id, {
        src: job.src,
        workerIdx: bestIdx,
        priority: job.priority,
        resolve: job.resolve,
        reject: job.reject
      });

      try {
        this._workers[bestIdx].postMessage({
          type: "decode",
          id: job.id,
          url: job.url,
          premultiply: job.premultiply,
          maxDim: job.maxDim || 0
        });
      } catch (err) {
        // Kill the broken worker so remaining queued jobs re-route to healthy workers instead of failing in a loop
        this._onWorkerError(bestIdx, err);
        break;
      }
    }
  }

  _onWorkerMessage(workerIdx, event) {
    const msg = event?.data;
    if (!msg) return;
    const act = this._active.get(msg.id);
    if (!act) {
      // Job was already cancelled on main thread — immediately release transferred bitmap to avoid VRAM/RAM leak!
      if (msg.bitmap && typeof msg.bitmap.close === "function") {
        try { msg.bitmap.close(); } catch {}
      }
      return;
    }

    this._active.delete(msg.id);
    this._untrackSrc(act.src, msg.id);
    this._workerLoad[workerIdx] = Math.max(0, (this._workerLoad[workerIdx] || 1) - 1);

    if (msg.aborted) {
      this.stats.aborted++;
      const err = new Error("aborted");
      err.aborted = true;
      act.reject(err);
    } else if (msg.notFound) {
      const err = new Error(msg.error || "not_found");
      err.notFound = true;
      act.reject(err);
    } else if (msg.bitmap) {
      this.stats.workerDecoded++;
      this.stats.totalDecodeMs += Number(msg.decodeMs) || 0;
      act.resolve(msg.bitmap);
    } else {
      this.stats.errors++;
      act.reject(new Error(msg.error || "decode_failed"));
    }

    this._dispatch();
    if (this._active.size === 0 && this._queue.length === 0) {
      this._scheduleIdleShutdown();
    }
  }

  _onWorkerError(workerIdx, err) {
    console.warn(`boundless | Tile decoder worker #${workerIdx} error:`, err?.message || err);
    const dead = this._workers[workerIdx];
    this._workers[workerIdx] = null;
    this._respawnAfterMs ??= [];
    this._respawnAfterMs[workerIdx] = performance.now() + 2000;
    if (dead) {
      try { dead.onmessage = null; dead.onerror = null; dead.onmessageerror = null; } catch {}
      try { dead.terminate(); } catch {}
    }
    // Reject all jobs assigned to this worker so callers fall back cleanly
    for (const [id, act] of Array.from(this._active.entries())) {
      if (act.workerIdx !== workerIdx) continue;
      this._active.delete(id);
      this._untrackSrc(act.src, id);
      this.stats.errors++;
      act.reject(new Error("worker_error"));
    }
    this._workerLoad[workerIdx] = 0;
    if (!this._workers.some(Boolean) && !this._canRespawnAny()) {
      this._supported = false;
    }
    this._dispatch();
    if (this._active.size === 0 && this._queue.length === 0) {
      this._scheduleIdleShutdown();
    }
  }

  getStats() {
    return {
      supported: this._supported,
      workers: this._workers.filter(Boolean).length,
      queued: this._queue.length,
      inFlight: this._active.size,
      workerDecoded: this.stats.workerDecoded,
      fallbackDecoded: this.stats.fallbackDecoded,
      aborted: this.stats.aborted,
      errors: this.stats.errors,
      avgDecodeMs: this.stats.workerDecoded > 0
        ? Math.round((this.stats.totalDecodeMs / this.stats.workerDecoded) * 100) / 100
        : 0
    };
  }

  destroy() {
    this._clearIdleTimer();
    this.cancelAll();
    this._clearIdleTimer();
    for (const w of this._workers) {
      if (!w) continue;
      try { w.onmessage = null; w.onerror = null; w.onmessageerror = null; } catch {}
      try { w.terminate?.(); } catch {}
    }
    this._workers = [];
    this._workerLoad = [];
    this._respawnCounts = [];
    this._initialized = false;
    this._supported = null;
  }
}
