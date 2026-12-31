import { computeWorkerClockwiseSweep } from "./vision-sweep-core.mjs";

let _sceneState = null;

self.onmessage = (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "sync") {
    _sceneState = {
      sceneId: msg.sceneId,
      levelId: msg.levelId,
      geomVer: msg.geomVer,
      maxR: msg.maxR,
      width: msg.width,
      height: msg.height,
      sceneRect: msg.sceneRect,
      rect: msg.rect,
      edges: msg.edges
    };
    return;
  }

  if (msg.type === "compute") {
    if (
      !_sceneState ||
      _sceneState.sceneId !== msg.sceneId ||
      _sceneState.levelId !== msg.levelId ||
      _sceneState.geomVer !== msg.geomVer
    ) {
      self.postMessage({
        type: "stale",
        reqId: msg.reqId,
        tokenId: msg.tokenId,
        slot: msg.slot
      });
      return;
    }

    try {
      const points = computeWorkerClockwiseSweep(_sceneState, msg.origin, msg.config);
      self.postMessage(
        {
          type: "result",
          reqId: msg.reqId,
          tokenId: msg.tokenId,
          slot: msg.slot,
          sceneId: msg.sceneId,
          levelId: msg.levelId,
          geomVer: msg.geomVer,
          originX: Math.round(msg.origin.x),
          originY: Math.round(msg.origin.y),
          sig: msg.sig,
          points
        },
        [points.buffer]
      );
    } catch (err) {
      self.postMessage({
        type: "error",
        reqId: msg.reqId,
        tokenId: msg.tokenId,
        slot: msg.slot,
        message: String(err?.message || err)
      });
    }
    return;
  }

  if (msg.type === "computeBatch") {
    if (
      !_sceneState ||
      _sceneState.sceneId !== msg.sceneId ||
      _sceneState.levelId !== msg.levelId ||
      _sceneState.geomVer !== msg.geomVer
    ) {
      self.postMessage({
        type: "stale",
        reqId: msg.reqId,
        tokenId: msg.tokenId,
        slot: msg.slot
      });
      return;
    }

    try {
      const items = Array.isArray(msg.items) ? msg.items : [];
      const results = [];
      const transfers = [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!it || !it.origin || !it.config) continue;
        const points = computeWorkerClockwiseSweep(_sceneState, it.origin, it.config);
        results.push({
          kind: it.kind || it.config.type || "sight",
          originX: Math.round(it.origin.x),
          originY: Math.round(it.origin.y),
          sig: it.sig,
          points
        });
        transfers.push(points.buffer);
      }
      self.postMessage(
        {
          type: "batchResult",
          reqId: msg.reqId,
          tokenId: msg.tokenId,
          slot: msg.slot,
          sceneId: msg.sceneId,
          levelId: msg.levelId,
          geomVer: msg.geomVer,
          results
        },
        transfers
      );
    } catch (err) {
      self.postMessage({
        type: "error",
        reqId: msg.reqId,
        tokenId: msg.tokenId,
        slot: msg.slot,
        message: String(err?.message || err)
      });
    }
  }
};
