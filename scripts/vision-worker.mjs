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
  }
};
