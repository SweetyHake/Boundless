/**
 * Pure, DOM/PIXI-free implementation of Foundry VTT v14's `ClockwiseSweepPolygon`
 * algorithm for off-main-thread Web Worker execution and Node.js parity tests.
 *
 * Mirrors Foundry v14's exact geometric predicates, edge filtering, vertex
 * deduplication, collinearity grouping, limited/threshold edge rules, and
 * Clipper-style point cleaning so worker output matches native sweeps verbatim.
 */

export const EDGE_SENSE_TYPES = Object.freeze({
  NONE: 0,
  LIMITED: 10,
  NORMAL: 20,
  PROXIMITY: 30,
  DISTANCE: 40
});

export const EDGE_DIRECTIONS = Object.freeze({
  BOTH: 0,
  LEFT: 1,
  RIGHT: 2
});

export const EDGE_DIRECTION_MODES = Object.freeze({
  NORMAL: 0,
  REVERSED: 1,
  BOTH: 2
});

const MAX_TEXTURE_SIZE = 65536; // 2^16
const MIN_DISTANCE_SQUARED = 0.25 * 0.25;
const TWO_PI = 2 * Math.PI;
const COLLINEAR_EPS = 1e-12;

export function orient2dFast(a, b, c) {
  return (a.y - c.y) * (b.x - c.x) - (a.x - c.x) * (b.y - c.y);
}

export function lineSegmentIntersects(a, b, c, d) {
  const xa = orient2dFast(a, b, c);
  const xb = orient2dFast(a, b, d);
  if (!xa && !xb) return false;
  if ((xa * xb) > 0) return false;
  return (orient2dFast(c, d, a) * orient2dFast(c, d, b)) <= 0;
}

export function lineLineIntersection(a, b, c, d) {
  if (((a.x === b.x) && (a.y === b.y)) || ((c.x === d.x) && (c.y === d.y))) return null;
  const dnm = (d.y - c.y) * (b.x - a.x) - (d.x - c.x) * (b.y - a.y);
  if (dnm === 0) return null;
  const t0 = ((d.x - c.x) * (a.y - c.y) - (d.y - c.y) * (a.x - c.x)) / dnm;
  return {
    x: a.x + t0 * (b.x - a.x),
    y: a.y + t0 * (b.y - a.y),
    t0
  };
}

function closestPointToSegment(c, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (dx === 0 && dy === 0) return a;
  const u = (((c.x - a.x) * dx) + ((c.y - a.y) * dy)) / (dx * dx + dy * dy);
  if (u < 0) return a;
  if (u > 1) return b;
  return { x: a.x + u * dx, y: a.y + u * dy };
}

const VERTEX_KEY_BIAS = 0x1000000; // 16,777,216 px bias avoids collisions for y < 0 and maps > 65,536 px
const VERTEX_KEY_STRIDE = 0x2000000; // 33,554,432 (max product ~1.12e15 < Number.MAX_SAFE_INTEGER 9e15)

function vertexKey(x, y) {
  return ((Math.round(x) + VERTEX_KEY_BIAS) * VERTEX_KEY_STRIDE) + (Math.round(y) + VERTEX_KEY_BIAS);
}

function WorkerVertex(x, y, round = true) {
  const rx = Math.round(x);
  const ry = Math.round(y);
  this.x = round ? rx : x;
  this.y = round ? ry : y;
  this.key = vertexKey(rx, ry);
  this.edges = new Set();
  this.cwEdges = new Set();
  this.ccwEdges = new Set();
  this.collinearVertices = new Set();
  this.isEndpoint = false;
  this.isLimitingCCW = false;
  this.isLimitingCW = false;
  this.isBlockingCCW = false;
  this.isBlockingCW = false;
  this.isInternal = false;
  this.restriction = EDGE_SENSE_TYPES.NONE;
  this._visited = false;
  this._d2 = undefined;
  this._index = undefined;
  this._angle = undefined;
  this._intersectionCoordinates = undefined;
}

function setFirst(set) {
  for (const v of set) return v;
  return undefined;
}

WorkerVertex.prototype.attachEdge = function (edge, orientation, type) {
  this.edges.add(edge);
  const sense = edge[type];
  if (sense > this.restriction) this.restriction = sense;
  if (orientation <= 0) this.cwEdges.add(edge);
  if (orientation >= 0) this.ccwEdges.add(edge);

  // Endpoint check
  let isEp = false;
  for (const e of this.edges) {
    const pA = e.vertexA || e.a;
    const pB = e.vertexB || e.b;
    const eqA = pA.key !== undefined ? (pA.key === this.key) : (pA.x === this.x && pA.y === this.y);
    const eqB = pB.key !== undefined ? (pB.key === this.key) : (pB.x === this.x && pB.y === this.y);
    if (eqA || eqB) { isEp = true; break; }
  }
  this.isEndpoint = isEp;

  const ccwSize = this.ccwEdges.size;
  if (ccwSize === 0) {
    this.isLimitingCCW = false;
    this.isBlockingCCW = false;
  } else if (ccwSize > 1) {
    this.isLimitingCCW = false;
    this.isBlockingCCW = true;
  } else {
    const lim = setFirst(this.ccwEdges)[type] === EDGE_SENSE_TYPES.LIMITED;
    this.isLimitingCCW = lim;
    this.isBlockingCCW = !lim;
  }

  const cwSize = this.cwEdges.size;
  if (cwSize === 0) {
    this.isLimitingCW = false;
    this.isBlockingCW = false;
  } else if (cwSize > 1) {
    this.isLimitingCW = false;
    this.isBlockingCW = true;
  } else {
    const lim = setFirst(this.cwEdges)[type] === EDGE_SENSE_TYPES.LIMITED;
    this.isLimitingCW = lim;
    this.isBlockingCW = !lim;
  }
};

function WorkerEdgeInstance(src) {
  this.id = src.id;
  this.a = src.a;
  this.b = src.b;
  this.bounds = src.bounds;
  this.type = src.type;
  this.direction = src.direction;
  this.sight = src.sight;
  this.light = src.light;
  this.darkness = src.darkness;
  this.move = src.move;
  this.sound = src.sound;
  this.priority = src.priority;
  this.threshold = src.threshold;
  this.intersections = src.intersections;
  this.vertexA = undefined;
  this.vertexB = undefined;
}

function addPoint(points, x, y) {
  const n = points.length;
  if (n === 0) {
    points.push(x, y);
    return;
  }
  if (n === 2) {
    const dx = points[0] - x;
    const dy = points[1] - y;
    if ((dx * dx) + (dy * dy) >= MIN_DISTANCE_SQUARED) points.push(x, y);
    return;
  }

  let x1 = x;
  let y1 = y;
  let x2 = points[n - 2];
  let y2 = points[n - 1];
  let x3 = points[n - 4];
  let y3 = points[n - 3];

  if (Math.abs(x1 - x2) > Math.abs(y1 - y2)) {
    if ((x1 > x2) !== (x1 < x3)) {
      if ((x2 > x1) === (x2 < x3)) {
        let tx = x1; x1 = x2; x2 = tx;
        let ty = y1; y1 = y2; y2 = ty;
      } else {
        let tx = x1; x1 = x3; x3 = x2; x2 = tx;
        let ty = y1; y1 = y3; y3 = y2; y2 = ty;
      }
    }
  } else if ((y1 > y2) !== (y1 < y3)) {
    if ((y2 > y1) === (y2 < y3)) {
      let tx = x1; x1 = x2; x2 = tx;
      let ty = y1; y1 = y2; y2 = ty;
    } else {
      let tx = x1; x1 = x3; x3 = x2; x2 = tx;
      let ty = y1; y1 = y3; y3 = y2; y2 = ty;
    }
  }

  const a = y2 - y3;
  const b = x3 - x2;
  const c = (a * (x1 - x2)) + (b * (y1 - y2));
  const denom = (a * a) + (b * b);
  const distanceSquared = denom > 0 ? (c * c) / denom : 0;
  if (distanceSquared >= MIN_DISTANCE_SQUARED) {
    points.push(x, y);
    return;
  }

  const dx = points[n - 4] - x;
  const dy = points[n - 3] - y;
  points.length -= 2;
  if ((dx * dx) + (dy * dy) >= MIN_DISTANCE_SQUARED) points.push(x, y);
}

function closePoints(points) {
  if (points.length < 6) {
    points.length = 0;
    return;
  }
  const x1 = points[0];
  const y1 = points[1];
  const x2 = points[2];
  const y2 = points[3];
  addPoint(points, x1, y1);
  addPoint(points, x2, y2);
  const n = points.length;
  points[0] = points[n - 4];
  points[1] = points[n - 3];
  points[2] = points[n - 2];
  points[3] = points[n - 1];
  points.length -= 4;
}

function applyThreshold(edge, type, origin, externalRadius) {
  const d = edge.threshold?.[type];
  const t = edge[type];
  if (!d || t < EDGE_SENSE_TYPES.PROXIMITY) return false;
  const proximity = t === EDGE_SENSE_TYPES.PROXIMITY;
  const pt = closestPointToSegment(origin, edge.a, edge.b);
  const sourceDistance = Math.hypot(pt.x - origin.x, pt.y - origin.y);
  return proximity ? Math.max(sourceDistance - externalRadius, 0) < d : (sourceDistance + externalRadius) > d;
}

function determineEdgeTypes(type, priority, config, sceneRect, origin) {
  const et = config.edgeTypes || {};
  const edgeTypes = {};
  const addEdgeType = (name, fallback, defaultMode, defaultPriority) => {
    const v = et[name] ?? fallback;
    if (v === true) edgeTypes[name] = { mode: defaultMode, priority: defaultPriority };
    else if (v === false) edgeTypes[name] = { mode: 0, priority: -Infinity };
    else {
      const mode = v.mode ?? defaultMode;
      const p = v.priority ?? defaultPriority;
      edgeTypes[name] = { mode, priority: mode === 1 ? p : -Infinity };
    }
  };

  if (type === "sight" && et.innerBounds === undefined && et.outerBounds === undefined) {
    const insideScene = (
      origin.x >= sceneRect.x &&
      origin.x <= sceneRect.x + sceneRect.width &&
      origin.y >= sceneRect.y &&
      origin.y <= sceneRect.y + sceneRect.height
    );
    if (insideScene) {
      edgeTypes.innerBounds = { mode: 2, priority: -Infinity };
      edgeTypes.outerBounds = { mode: 0, priority: -Infinity };
    } else {
      edgeTypes.innerBounds = { mode: 0, priority: -Infinity };
      edgeTypes.outerBounds = { mode: 2, priority: -Infinity };
    }
  } else {
    addEdgeType("innerBounds", false, 2, -Infinity);
    addEdgeType("outerBounds", true, 2, -Infinity);
  }

  addEdgeType("wall", true, 1, -Infinity);
  const includeSources = type === "sight" || type === "light" || type === "darkness";
  addEdgeType("source", includeSources, 1, priority);
  return edgeTypes;
}

/**
 * Compute an unconstrained `ClockwiseSweepPolygon` point array for a synced level snapshot.
 *
 * @param {object} sceneState  `{ maxR, width, height, sceneRect, rect, edges: Array }`
 * @param {{ x: number, y: number }} rawOrigin
 * @param {object} config  `{ type, priority, externalRadius, useThreshold, edgeDirectionMode, edgeTypes, boundingBox }`
 * @returns {Float64Array}
 */
export function computeWorkerClockwiseSweep(sceneState, rawOrigin, config = {}) {
  const origin = { x: Math.round(rawOrigin.x), y: Math.round(rawOrigin.y) };
  const origElev = Number.isFinite(rawOrigin?.elevation) ? rawOrigin.elevation : NaN;
  if (!(origin.x >= 0 && origin.x <= sceneState.width && origin.y >= 0 && origin.y <= sceneState.height)) {
    return new Float64Array(0);
  }

  const type = config.type || "sight";
  const priority = config.priority ?? 0;
  const externalRadius = config.externalRadius ?? 0;
  const useThreshold = Boolean(config.useThreshold);
  const edgeDirectionMode = config.edgeDirectionMode ?? EDGE_DIRECTION_MODES.NORMAL;
  const rayDistance2 = sceneState.maxR * sceneState.maxR;

  const edgeTypes = determineEdgeTypes(type, priority, config, sceneState.sceneRect, origin);
  const useInnerBounds = edgeTypes.innerBounds.mode === 2;

  // Bounding box: match Foundry's `_defineBoundingBox` (ceil + pad 1)
  let bb = config.boundingBox;
  if (!bb) {
    const base = useInnerBounds ? sceneState.sceneRect : sceneState.rect;
    const x = Math.floor(base.x) - 1;
    const y = Math.floor(base.y) - 1;
    const w = Math.ceil(base.width) + 2;
    const h = Math.ceil(base.height) + 2;
    bb = { left: x, top: y, right: x + w, bottom: y + h };
  }

  // Step 1: Identify candidate edges
  const allEdges = sceneState.edges;
  const edges = [];
  const edgeMap = new Map();
  const bbL = bb.left;
  const bbR = bb.right;
  const bbT = bb.top;
  const bbB = bb.bottom;

  for (let i = 0; i < allEdges.length; i++) {
    const src = allEdges[i];
    const et = src.type;
    if (et === "innerBounds") {
      if (useInnerBounds) {
        const cloned = new WorkerEdgeInstance(src);
        edges.push(cloned);
        edgeMap.set(cloned.id, cloned);
      }
      continue;
    }
    if (et === "outerBounds") {
      if (!useInnerBounds) {
        const cloned = new WorkerEdgeInstance(src);
        edges.push(cloned);
        edgeMap.set(cloned.id, cloned);
      }
      continue;
    }

    const eb = src.bounds;
    if (eb && (eb.right < bbL || eb.left > bbR || eb.bottom < bbT || eb.top > bbB)) continue;

    const edgeTypeCfg = edgeTypes[et];
    const m = edgeTypeCfg?.mode;
    if (!m) continue;
    if (m !== 2) {
      if (src.priority < edgeTypeCfg.priority) continue;
      if (src[type] === EDGE_SENSE_TYPES.NONE) continue;
      const orient = orient2dFast(src.a, src.b, origin);
      if (orient === 0) continue;
      const side = orient < 0 ? EDGE_DIRECTIONS.LEFT : EDGE_DIRECTIONS.RIGHT;
      if (src.direction && edgeDirectionMode !== EDGE_DIRECTION_MODES.BOTH) {
        if ((edgeDirectionMode === EDGE_DIRECTION_MODES.NORMAL) === (side === src.direction)) continue;
      }
      if (src.whTop !== undefined && Number.isFinite(origElev)) {
        if (origElev >= src.whTop || origElev < src.whBottom) continue;
      }
      if (useThreshold && applyThreshold(src, type, origin, externalRadius)) continue;
    }

    const cloned = new WorkerEdgeInstance(src);
    edges.push(cloned);
    edgeMap.set(cloned.id, cloned);
  }

  if (!edges.length) return new Float64Array(0);

  // Step 2: Identify vertices & edge intersections
  const verticesMap = new Map();
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    const ax = edge.a.x;
    const ay = edge.a.y;
    const ak = vertexKey(ax, ay);
    let vA = verticesMap.get(ak);
    if (!vA) {
      vA = new WorkerVertex(ax, ay, true);
      verticesMap.set(ak, vA);
    }

    const bx = edge.b.x;
    const by = edge.b.y;
    const bk = vertexKey(bx, by);
    let vB = verticesMap.get(bk);
    if (!vB) {
      vB = new WorkerVertex(bx, by, true);
      verticesMap.set(bk, vB);
    }

    const o = orient2dFast(origin, vA, vB);
    if (o > 0) {
      edge.vertexA = vB;
      edge.vertexB = vA;
      vB.attachEdge(edge, -1, type);
      vA.attachEdge(edge, 1, type);
    } else {
      edge.vertexA = vA;
      edge.vertexB = vB;
      if (o !== 0) {
        vA.attachEdge(edge, -1, type);
        vB.attachEdge(edge, 1, type);
      }
    }
  }

  // Edge intersections (precomputed by Foundry on level.edges)
  const processed = new Set();
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    const inters = edge.intersections;
    if (inters && inters.length) {
      for (let j = 0; j < inters.length; j++) {
        const x = inters[j];
        const other = edgeMap.get(x.edgeId);
        if (!other || processed.has(other)) continue;
        const pt = x.pt;
        const vk = vertexKey(Math.round(pt.x), Math.round(pt.y));
        let v = verticesMap.get(vk);
        if (!v) {
          v = new WorkerVertex(pt.x, pt.y, true);
          v._intersectionCoordinates = pt;
          verticesMap.set(vk, v);
        }
        if (!v.edges.has(edge)) {
          const dir = orient2dFast(origin, edge.vertexB, pt) < 0 ? 1
            : (orient2dFast(origin, edge.vertexA, pt) > 0 ? -1 : 0);
          v.attachEdge(edge, dir, type);
        }
        if (!v.edges.has(other)) {
          const dir = orient2dFast(origin, other.vertexB, pt) < 0 ? 1
            : (orient2dFast(origin, other.vertexA, pt) > 0 ? -1 : 0);
          v.attachEdge(other, dir, type);
        }
      }
    }
    processed.add(edge);
  }

  // Step 3: Execute radial sweep
  const initialTarget = { x: Math.round(origin.x - rayDistance2), y: origin.y };
  const activeEdges = new Set();
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    if (lineSegmentIntersects(origin, initialTarget, edge.vertexA, edge.vertexB)) {
      activeEdges.add(edge);
    }
  }

  const size = verticesMap.size;
  if (!size) return new Float64Array(0);
  const vertices = new Array(size);
  let idx = 0;
  for (const v of verticesMap.values()) {
    const p = v._intersectionCoordinates || v;
    const dx = origin.x - p.x;
    const dy = origin.y - p.y;
    const rawAngle = Math.atan2(dy, dx);
    v._angle = (rawAngle + TWO_PI) % TWO_PI;
    v._d2 = (dx * dx) + (dy * dy);
    vertices[idx++] = v;
  }

  vertices.sort((a, b) => {
    const ad = a._angle - b._angle;
    return ad !== 0 ? ad : (a._d2 - b._d2);
  });

  // Unify collinear groups
  let groupStart = -1;
  for (let j = 1; j < vertices.length; j++) {
    if (Math.abs(vertices[j]._angle - vertices[j - 1]._angle) <= COLLINEAR_EPS) {
      if (groupStart === -1) groupStart = j - 1;
    } else if (groupStart !== -1) {
      for (let a = groupStart; a < j - 1; a++) {
        const va = vertices[a];
        for (let b = a + 1; b <= j - 1; b++) {
          const vb = vertices[b];
          va.collinearVertices.add(vb);
          vb.collinearVertices.add(va);
        }
      }
      groupStart = -1;
    }
  }
  if (groupStart !== -1) {
    const end = vertices.length - 1;
    for (let a = groupStart; a < end; a++) {
      const va = vertices[a];
      for (let b = a + 1; b <= end; b++) {
        const vb = vertices[b];
        va.collinearVertices.add(vb);
        vb.collinearVertices.add(va);
      }
    }
  }

  const updateActiveEdges = (vertex) => {
    for (const ccw of vertex.ccwEdges) {
      if (!vertex.cwEdges.has(ccw)) activeEdges.delete(ccw);
    }
    for (const cw of vertex.cwEdges) {
      if (cw.vertexA._visited && cw.vertexB._visited) continue;
      activeEdges.add(cw);
    }
    vertex._visited = true;
  };

  const points = [];
  let sweepIndex = 1;

  for (let i = 0; i < vertices.length; i++) {
    const vertex = vertices[i];
    if (vertex._visited) continue;
    vertex._index = sweepIndex++;
    updateActiveEdges(vertex);

    const hasCollinear = vertex.collinearVertices.size > 0;
    if (hasCollinear) {
      for (const cv of vertex.collinearVertices) {
        for (const ccv of cv.collinearVertices) {
          vertex.collinearVertices.add(ccv);
        }
      }
      vertex.collinearVertices.delete(vertex);
      for (const cv of vertex.collinearVertices) {
        cv._index = sweepIndex++;
        updateActiveEdges(cv);
      }
    }

    // Check if behind active edges
    let wasLimited = false;
    let isBehind = false;
    for (const edge of activeEdges) {
      if (vertex.edges.has(edge)) continue;
      if (orient2dFast(edge.vertexA, edge.vertexB, vertex) > 0) {
        if ((edge[type] === EDGE_SENSE_TYPES.LIMITED) && !wasLimited) wasLimited = true;
        else { isBehind = true; break; }
      }
    }
    if (isBehind) continue;

    const nccw = vertex.ccwEdges.size;
    if (nccw) {
      const ccwLimited = !wasLimited && vertex.isLimitingCCW;
      const cwLimited = !wasLimited && vertex.isLimitingCW;
      if (!hasCollinear && cwLimited && ccwLimited) continue;
      if (!ccwLimited && !cwLimited && vertex.cwEdges.size) {
        addPoint(points, vertex.x, vertex.y);
        continue;
      }
    }

    // _switchEdge
    const rdx = vertex.x - origin.x;
    const rdy = vertex.y - origin.y;
    const rLen2 = (rdx * rdx) + (rdy * rdy);
    const rt = rLen2 > 0 ? Math.sqrt(rayDistance2 / rLen2) : 0;
    const rayB = { x: origin.x + (rt * rdx), y: origin.y + (rt * rdy) };

    const cand = [vertex];
    if (hasCollinear) {
      for (const cv of vertex.collinearVertices) cand.push(cv);
    }
    const keys = new Set();
    for (let k = 0; k < cand.length; k++) {
      const v = cand[k];
      keys.add(v.key);
      if (v._d2 === undefined) {
        const ddx = v.x - origin.x;
        const ddy = v.y - origin.y;
        v._d2 = (ddx * ddx) + (ddy * ddy);
      }
    }

    for (const edge of activeEdges) {
      if (keys.has(edge.vertexA.key) || keys.has(edge.vertexB.key)) continue;
      const x = lineLineIntersection(origin, rayB, edge.vertexA, edge.vertexB);
      if (!x) continue;
      const c = new WorkerVertex(x.x, x.y, false);
      c.attachEdge(edge, 0, type);
      c.isInternal = true;
      const ddx = x.x - origin.x;
      const ddy = x.y - origin.y;
      c._d2 = (ddx * ddx) + (ddy * ddy);
      cand.push(c);
    }

    cand.sort((a, b) => a._d2 - b._d2);

    let limitedCW = false;
    let limitedCCW = false;
    let blockedCW = false;
    let blockedCCW = false;
    let blockedCWPrev = false;
    let blockedCCWPrev = false;
    let insertMode = 0; // 0 = unset, 1 = unshift, 2 = push
    const collisions = [];

    for (let k = 0; k < cand.length; k++) {
      const x = cand[k];
      if (x.isInternal) {
        const xIsLimited = x.restriction === EDGE_SENSE_TYPES.LIMITED;
        if (!blockedCW && !blockedCCW && !xIsLimited) break;
        blockedCW = blockedCW || !xIsLimited || limitedCW;
        blockedCCW = blockedCCW || !xIsLimited || limitedCCW;
        limitedCW = true;
        limitedCCW = true;
      } else {
        blockedCW = blockedCW || (limitedCW && x.isLimitingCW) || x.isBlockingCW;
        blockedCCW = blockedCCW || (limitedCCW && x.isLimitingCCW) || x.isBlockingCCW;
        limitedCW = limitedCW || x.isLimitingCW;
        limitedCCW = limitedCCW || x.isLimitingCCW;
      }

      if (blockedCW) {
        if (!insertMode) insertMode = 1;
        if (!blockedCWPrev) {
          if (insertMode === 1) collisions.unshift(x);
          else collisions.push(x);
        }
      }
      if (blockedCCW) {
        if (!insertMode) insertMode = 2;
        if (!blockedCCWPrev) {
          if (insertMode === 1) collisions.unshift(x);
          else collisions.push(x);
        }
      }

      if (blockedCW && blockedCCW) break;
      blockedCWPrev = blockedCWPrev || blockedCW;
      blockedCCWPrev = blockedCCWPrev || blockedCCW;
    }

    for (let k = 0; k < collisions.length; k++) {
      addPoint(points, collisions[k].x, collisions[k].y);
    }
  }

  closePoints(points);
  return Float64Array.from(points);
}
