import { MODULE_ID, loc, escapeHtml } from "./utils.mjs";

/**
 * Boundless Wall Geometry Optimizer & Gap Repair (Foundry VTT v14+).
 *
 * One-shot GM utility with zero runtime overhead:
 *  1. Repairs micro-gaps between wall endpoints and T-junctions on the same level set.
 *  2. Simplifies collinear / near-collinear wall chains via Douglas-Peucker with intersection
 *     validation, preserving doors, one-way walls, animations, proximity/distance senses,
 *     v14 level assignments, and walls carrying module flags.
 */

export const WALL_TYPES = ["normal", "invisible", "terrain", "ethereal", "door", "secret"];
export const ALL_LEVELS = "";

function wallConsts() {
  const C = globalThis.CONST ?? {};
  const door = C.WALL_DOOR_TYPES ?? C.WALL_DOORS ?? {};
  const move = C.WALL_MOVEMENT_TYPES ?? {};
  const dir = C.EDGE_DIRECTIONS ?? C.WALL_DIRECTIONS ?? {};
  const sense = C.EDGE_SENSE_TYPES ?? C.WALL_SENSE_TYPES ?? {};
  return {
    DOOR_NONE: door.NONE ?? 0,
    DOOR_DOOR: door.DOOR ?? 1,
    DOOR_SECRET: door.SECRET ?? 2,
    MOVE_NONE: move.NONE ?? 0,
    DIR_BOTH: dir.BOTH ?? 0,
    SENSE_NONE: sense.NONE ?? 0,
    SENSE_LIMITED: sense.LIMITED ?? 10,
    SENSE_PROXIMITY: sense.PROXIMITY ?? 30,
    SENSE_DISTANCE: sense.DISTANCE ?? 40
  };
}

export function levelIds(wall) {
  return Array.from(wall?.levels ?? []).sort();
}

export function wallType(wall) {
  const c = wallConsts();
  if (wall.door === c.DOOR_SECRET) return "secret";
  if (wall.door === c.DOOR_DOOR) return "door";
  if (wall.move === c.MOVE_NONE) return "ethereal";
  const senses = [wall.sight, wall.light, wall.sound];
  if (senses.every((v) => v === c.SENSE_NONE)) return "invisible";
  if (senses.includes(c.SENSE_LIMITED)) return "terrain";
  return "normal";
}

function hasMeaningfulFlags(flags) {
  if (!flags || typeof flags !== "object") return false;
  for (const val of Object.values(flags)) {
    if (val && typeof val === "object") {
      if (Object.keys(val).length > 0) return true;
    } else if (val !== undefined && val !== null) {
      return true;
    }
  }
  return false;
}

function isProtectedWall(wall) {
  const c = wallConsts();
  return (
    (wall.door ?? c.DOOR_NONE) !== c.DOOR_NONE ||
    (wall.dir ?? c.DIR_BOTH) !== c.DIR_BOTH ||
    wall.animation != null ||
    hasMeaningfulFlags(wall.flags) ||
    [wall.sight, wall.light, wall.sound].some((v) => v === c.SENSE_PROXIMITY || v === c.SENSE_DISTANCE)
  );
}

const makePoint = (x, y) => ({ x, y, key: `${x},${y}` });
const samePoint = (a, b) => a.x === b.x && a.y === b.y;
const distSqPts = (a, b) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
const cross2d = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
const withinRange = (value, a, b) => value >= Math.min(a, b) && value <= Math.max(a, b);
const pointOnSegment = (p, a, b) => cross2d(a, b, p) === 0 && withinRange(p.x, a.x, b.x) && withinRange(p.y, a.y, b.y);
const shareLevel = (a, b) => !a.length || !b.length || a.some((id) => b.includes(id));

function orient2d(a, b, c) {
  if (typeof globalThis.foundry?.utils?.orient2dFast === "function") {
    return foundry.utils.orient2dFast(a, b, c);
  }
  return (a.x - c.x) * (b.y - c.y) - (a.y - c.y) * (b.x - c.x);
}

function segmentIntersectsStrict(a, b, c, d) {
  if (typeof globalThis.foundry?.utils?.lineSegmentIntersects === "function") {
    return foundry.utils.lineSegmentIntersects(a, b, c, d);
  }
  const xa = cross2d(a, b, c);
  const xb = cross2d(a, b, d);
  const xc = cross2d(c, d, a);
  const xd = cross2d(c, d, b);
  if (((xa > 0 && xb < 0) || (xa < 0 && xb > 0)) && ((xc > 0 && xd < 0) || (xc < 0 && xd > 0))) {
    return true;
  }
  if (xa === 0 && pointOnSegment(c, a, b)) return true;
  if (xb === 0 && pointOnSegment(d, a, b)) return true;
  if (xc === 0 && pointOnSegment(a, c, d)) return true;
  if (xd === 0 && pointOnSegment(b, c, d)) return true;
  return false;
}

function makeRect(x, y, width, height) {
  if (typeof globalThis.PIXI?.Rectangle === "function") {
    const r = new PIXI.Rectangle(x, y, width, height);
    if (typeof r.enlarge === "function") return r;
  }
  return {
    x,
    y,
    width,
    height,
    clone() {
      return makeRect(this.x, this.y, this.width, this.height);
    },
    enlarge(other) {
      const minX = Math.min(this.x, other.x);
      const minY = Math.min(this.y, other.y);
      const maxX = Math.max(this.x + this.width, other.x + other.width);
      const maxY = Math.max(this.y + this.height, other.y + other.height);
      this.x = minX;
      this.y = minY;
      this.width = maxX - minX;
      this.height = maxY - minY;
      return this;
    }
  };
}

function boundsOf(a, b, margin = 0.5) {
  return makeRect(
    Math.min(a.x, b.x) - margin,
    Math.min(a.y, b.y) - margin,
    Math.abs(a.x - b.x) + 2 * margin,
    Math.abs(a.y - b.y) + 2 * margin
  );
}

function createSpatialIndex(bounds) {
  const Qt = globalThis.foundry?.canvas?.geometry?.Quadtree;
  if (typeof Qt === "function" && typeof globalThis.PIXI?.Rectangle === "function" && bounds instanceof PIXI.Rectangle) {
    return new Qt(bounds, { maxDepth: 8 });
  }
  const entries = [];
  return {
    insert(entry) {
      entries.push(entry);
    },
    getObjects(rect) {
      const out = new Set();
      const rx1 = rect.x + rect.width;
      const ry1 = rect.y + rect.height;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const r = e.r;
        if (r.x <= rx1 && r.x + r.width >= rect.x && r.y <= ry1 && r.y + r.height >= rect.y) {
          out.add(e.t);
        }
      }
      return out;
    }
  };
}

function distSqPointToSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return (p.x - a.x) ** 2 + (p.y - a.y) ** 2;
  const x = p.x - a.x;
  const y = p.y - a.y;
  const proj = x * dx + y * dy;
  if (proj <= 0) return x * x + y * y;
  if (proj >= lenSq) return (p.x - b.x) ** 2 + (p.y - b.y) ** 2;
  return (x * dy - y * dx) ** 2 / lenSq;
}

function simplifyChain(points, epsilon) {
  const end = points.length - 1;
  const anchors = [0, end];
  if (points[0].key === points[end].key) {
    let opposite = 0;
    let farthest = 0;
    for (let i = 1; i < end; i++) {
      if (distSqPts(points[i], points[0]) > distSqPts(points[opposite], points[0])) {
        opposite = i;
      }
    }
    const fromAxis = (p) => Math.abs(orient2d(points[0], points[opposite], p));
    for (let i = 1; i < end; i++) {
      if (fromAxis(points[i]) > fromAxis(points[farthest])) farthest = i;
    }
    if (!farthest) return [];
    anchors.splice(1, 0, Math.min(opposite, farthest), Math.max(opposite, farthest));
  }
  const keep = new Set(anchors);
  const pending = anchors.slice(1).map((last, i) => [anchors[i], last]);
  const epsSq = epsilon * epsilon;
  while (pending.length) {
    const [first, last] = pending.pop();
    let farthest = first;
    let maxDist = epsSq;
    for (let i = first + 1; i < last; i++) {
      const d = distSqPointToSegment(points[i], points[first], points[last]);
      if (d > maxDist) {
        maxDist = d;
        farthest = i;
      }
    }
    if (farthest === first) continue;
    keep.add(farthest);
    pending.push([first, farthest], [farthest, last]);
  }
  return [...keep].sort((a, b) => a - b);
}

function segmentsCollide(a, b, { a: c, b: d }) {
  const shared = [a, b].find((p) => p.key === c.key || p.key === d.key);
  const collinear = orient2d(a, b, c) === 0 && orient2d(a, b, d) === 0;
  if (!collinear) return !shared && segmentIntersectsStrict(a, b, c, d);

  const axis = a.x !== b.x ? "x" : "y";
  const start = Math.max(Math.min(a[axis], b[axis]), Math.min(c[axis], d[axis]));
  const end = Math.min(Math.max(a[axis], b[axis]), Math.max(c[axis], d[axis]));
  return shared ? start < end : start <= end;
}

function* walkChains(segments, incident) {
  const visited = new Set();

  function neighbor(segment, endpoint) {
    const touching = incident.get(endpoint.key).filter((other) => shareLevel(segment.levels, other.levels));
    if (touching.length !== 2) return null;
    const next = touching.find((other) => other !== segment);
    return next?.group === segment.group ? next : null;
  }

  function walk(segment, start) {
    const points = [start];
    const edges = [];
    let edge = segment;
    while (edge && !visited.has(edge)) {
      const last = points[points.length - 1];
      const next = last.key === edge.a.key ? edge.b : edge.a;
      points.push(next);
      edges.push(edge);
      visited.add(edge);
      edge = neighbor(edge, next);
    }
    return { points, edges };
  }

  for (const closed of [false, true]) {
    for (const segment of segments) {
      if (!segment.group || visited.has(segment)) continue;
      const start = closed ? segment.a : [segment.a, segment.b].find((p) => !neighbor(segment, p));
      if (!start) continue;
      const chain = walk(segment, start);
      const { points, edges } = chain;
      if (edges.length < 2) continue;
      const unique = points[0].key === points[points.length - 1].key ? points.slice(0, -1) : points;
      if (new Set(unique.map((p) => p.key)).size === unique.length) yield chain;
    }
  }
}

/**
 * Plan Douglas-Peucker simplification for a Map<wallId, wallObject>.
 */
export function planWallSimplification(snapshot, {
  epsilon = 4,
  types = new Set(["normal", "invisible", "terrain", "ethereal"]),
  levels = null
} = {}) {
  const incident = new Map();
  const segments = [];
  let bounds = null;
  let selected = 0;
  let protectedCount = 0;

  for (const [id, wall] of snapshot) {
    const { _id, c, flags: _wallFlags, ...properties } = wall;
    const levelsOfWall = levelIds(wall);
    const levelAllowed = !levels
      ? true
      : (levelsOfWall.length ? levelsOfWall.every((lvl) => levels.has(lvl)) : levels.has(ALL_LEVELS));
    const targeted = types.has(wallType(wall)) && levelAllowed;
    if (targeted) selected++;

    const valid = Array.isArray(c) && c.length === 4 && c.every(Number.isSafeInteger);
    if (!valid) {
      if (targeted) protectedCount++;
      continue;
    }
    const a = makePoint(c[0], c[1]);
    const b = makePoint(c[2], c[3]);
    const skip = a.key === b.key || isProtectedWall(wall);
    if (targeted && skip) protectedCount++;

    const group = targeted && !skip ? JSON.stringify({ ...properties, levels: levelsOfWall }) : null;
    const segment = { id, a, b, levels: levelsOfWall, group };
    segments.push(segment);

    for (const key of new Set([a.key, b.key])) {
      if (!incident.has(key)) incident.set(key, []);
      incident.get(key).push(segment);
    }

    const rect = boundsOf(a, b);
    if (bounds) bounds.enlarge(rect);
    else bounds = rect;
  }

  const updates = [];
  const deleteIds = [];
  if (bounds && selected > protectedCount) {
    const index = createSpatialIndex(bounds);
    const insert = (seg) => index.insert({ r: boundsOf(seg.a, seg.b), t: seg });
    for (const seg of segments) insert(seg);

    for (const { points, edges } of walkChains(segments, incident)) {
      const keep = simplifyChain(points, epsilon);
      for (let i = 1; i < keep.length; i++) {
        const first = keep[i - 1];
        const last = keep[i];
        if (last - first < 2) continue;
        const a = points[first];
        const b = points[last];
        const replaced = new Set(edges.slice(first, last));
        const lvls = edges[first].levels;
        const neighbors = (p1, p2) =>
          [...index.getObjects(boundsOf(p1, p2))].filter((other) => shareLevel(lvls, other.levels));

        const originalCrossing = [...replaced].some((edge) =>
          neighbors(edge.a, edge.b).some((other) => other !== edge && segmentsCollide(edge.a, edge.b, other))
        );
        if (originalCrossing) continue;
        if (neighbors(a, b).some((other) => !replaced.has(other) && segmentsCollide(a, b, other))) continue;

        updates.push({ _id: edges[first].id, c: [a.x, a.y, b.x, b.y] });
        for (const edge of edges.slice(first + 1, last)) deleteIds.push(edge.id);
        insert({ a, b, levels: lvls });
      }
    }
  }

  return { updates, deleteIds, selected, protectedCount, total: snapshot.size };
}

// ---------------------------------------------------------------------------
// Wall Gap Repair (Endpoint Clustering & T-Junction Snapping)
// ---------------------------------------------------------------------------

function segmentContact([a, b], [c, d]) {
  const abC = cross2d(a, b, c);
  const abD = cross2d(a, b, d);
  const cdA = cross2d(c, d, a);
  const cdB = cross2d(c, d, b);
  if (abC * abD < 0 && cdA * cdB < 0) return { crossing: true };
  const touches = [a, b, c, d].filter((pt) => pointOnSegment(pt, a, b) && pointOnSegment(pt, c, d));
  if (!touches.length) return null;
  if (touches.some((pt) => !samePoint(pt, touches[0]))) return { crossing: true };
  return { point: touches[0] };
}

function moveJoint(nodes, target, index) {
  const changed = new Map();
  for (const { wall, end } of nodes) {
    if (samePoint(wall.points[end], target)) continue;
    const points = changed.get(wall) ?? [...wall.points];
    points[end] = target;
    changed.set(wall, points);
  }
  for (const [wall, [a, b]] of changed) {
    const [start, end] = wall.original;
    if ((b.x - a.x) * (end.x - start.x) + (b.y - a.y) * (end.y - start.y) <= 0) return false;
    const area = boundsOf(a, b);
    area.enlarge(boundsOf(wall.points[0], wall.points[1]));
    for (const other of index.getObjects(area)) {
      if (other === wall || !shareLevel(wall.levels, other.levels)) continue;
      const before = segmentContact(wall.points, other.points);
      const after = segmentContact([a, b], changed.get(other) ?? other.points);
      if (before?.crossing || after?.crossing || (before && !after)) return false;
      if (!before && after && !samePoint(after.point, target)) return false;
    }
  }
  for (const [wall, points] of changed) wall.points = points;
  return changed.size > 0;
}

function repairEndpoints(segments, radius, index) {
  const cells = new Map();
  const cellKey = (levelKey, x, y) => `${levelKey}:${x},${y}`;
  for (const wall of segments) {
    for (let end = 0; end < 2; end++) {
      const pt = wall.original[end];
      const x = Math.floor(pt.x / radius);
      const y = Math.floor(pt.y / radius);
      const key = cellKey(wall.levelKey, x, y);
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push({ wall, end, point: pt, x, y });
    }
  }

  let fixed = 0;
  const visited = new Set();
  const radiusSq = radius * radius;
  for (const cell of cells.values()) {
    for (const start of cell) {
      if (visited.has(start)) continue;
      const nodes = [start];
      visited.add(start);
      for (const { wall, point, x, y } of nodes) {
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            for (const node of cells.get(cellKey(wall.levelKey, x + dx, y + dy)) ?? []) {
              if (node.wall === wall || visited.has(node) || distSqPts(point, node.point) > radiusSq) continue;
              nodes.push(node);
              visited.add(node);
            }
          }
        }
      }
      if (nodes.length < 2 || new Set(nodes.map((n) => n.wall)).size !== nodes.length) continue;
      const positions = new Map();
      let minX = start.point.x;
      let maxX = minX;
      let minY = start.point.y;
      let maxY = minY;
      for (const { wall, point } of nodes) {
        const key = `${point.x},${point.y}`;
        const prior = positions.get(key);
        positions.set(key, { point, fixed: Boolean(prior) || wall.fixed });
        minX = Math.min(minX, point.x);
        maxX = Math.max(maxX, point.x);
        minY = Math.min(minY, point.y);
        maxY = Math.max(maxY, point.y);
      }
      if (positions.size < 2 || (maxX - minX) ** 2 + (maxY - minY) ** 2 > radiusSq) continue;
      const anchors = [...positions.values()].filter((p) => p.fixed);
      if (anchors.length > 1) continue;
      const target = anchors[0]?.point ?? { x: Math.round((minX + maxX) / 2), y: Math.round((minY + maxY) / 2) };
      if (moveJoint(nodes, target, index)) fixed++;
    }
  }
  return fixed;
}

function gcd(a, b) {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return 0;
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a;
}

function repairTees(segments, radius, index) {
  let fixed = 0;
  const radiusSq = radius * radius;
  for (const wall of segments) {
    if (wall.fixed) continue;
    for (let end = 0; end < 2; end++) {
      const pt = wall.points[end];
      let nearest = null;
      let ambiguous = false;
      for (const other of index.getObjects(boundsOf(pt, pt, radius + 0.5))) {
        if (other === wall || !shareLevel(wall.levels, other.levels)) continue;
        const [a, b] = other.points;
        if (pointOnSegment(pt, a, b)) {
          nearest = null;
          break;
        }
        if (wall.levelKey !== other.levelKey) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const lenSq = dx * dx + dy * dy;
        if (lenSq === 0) continue;
        const t = ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / lenSq;
        if (t <= 0 || t >= 1) continue;
        const steps = gcd(dx, dy);
        if (!steps) continue;
        const step = Math.round(t * steps);
        if (!step || step === steps) continue;
        const target = { x: a.x + step * (dx / steps), y: a.y + step * (dy / steps) };
        const dist = distSqPts(pt, target);
        if (dist > radiusSq) continue;
        if (!nearest || dist < nearest.distance) {
          nearest = { target, distance: dist };
          ambiguous = false;
        } else if (dist === nearest.distance && !samePoint(target, nearest.target)) {
          ambiguous = true;
        }
      }
      if (nearest && !ambiguous && moveJoint([{ wall, end }], nearest.target, index)) fixed++;
    }
  }
  return fixed;
}

export function planWallGapRepair(snapshot, { endpointRadius = 4, teeRadius = 4 } = {}) {
  const segments = [];
  let bounds = null;
  const margin = Math.max(endpointRadius || 0, teeRadius || 0) + 0.5;
  const c = wallConsts();

  for (const [id, wall] of snapshot) {
    const coords = wall.c;
    if (!Array.isArray(coords) || coords.length !== 4 || !coords.every(Number.isSafeInteger)) continue;
    const points = [{ x: coords[0], y: coords[1] }, { x: coords[2], y: coords[3] }];
    if (samePoint(points[0], points[1])) continue;
    const rect = boundsOf(points[0], points[1], margin);
    const levels = levelIds(wall);
    segments.push({
      id,
      points,
      original: points,
      rect,
      levels,
      levelKey: JSON.stringify(levels),
      fixed: ((wall.door ?? c.DOOR_NONE) !== c.DOOR_NONE) || hasMeaningfulFlags(wall.flags)
    });
    if (bounds) bounds.enlarge(rect);
    else bounds = rect.clone();
  }

  if (!bounds) return { updates: [], endpoints: 0, tees: 0 };
  const index = createSpatialIndex(bounds);
  for (const seg of segments) index.insert({ r: seg.rect, t: seg });

  const endpoints = endpointRadius > 0 ? repairEndpoints(segments, endpointRadius, index) : 0;
  const tees = teeRadius > 0 ? repairTees(segments, teeRadius, index) : 0;
  const updates = segments
    .filter((wall) => wall.points !== wall.original)
    .map(({ id, points: [a, b] }) => ({ _id: id, c: [a.x, a.y, b.x, b.y] }));

  return { updates, endpoints, tees };
}

// ---------------------------------------------------------------------------
// Combined Plan & Scene Application + Undo History
// ---------------------------------------------------------------------------

export function buildSceneWallSnapshot(scene) {
  const map = new Map();
  for (const doc of scene?.walls ?? []) {
    const raw = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
    const id = raw._id ?? doc.id;
    if (id) map.set(id, raw);
  }
  return map;
}

/**
 * Compute a combined gap-repair + Douglas-Peucker simplification plan on a wall snapshot.
 */
export function planCombinedWallOptimization(snapshot, {
  repairGaps = true,
  endpointRadius = 4,
  teeRadius = 4,
  simplify = true,
  epsilon = 4,
  types = new Set(["normal", "invisible", "terrain", "ethereal"]),
  levels = null
} = {}) {
  const working = new Map();
  for (const [id, wall] of snapshot) {
    working.set(id, { ...wall, c: Array.isArray(wall.c) ? [...wall.c] : wall.c });
  }

  const finalUpdates = new Map();
  let endpointsFixed = 0;
  let teesFixed = 0;

  if (repairGaps && (endpointRadius > 0 || teeRadius > 0)) {
    const gapPlan = planWallGapRepair(working, { endpointRadius, teeRadius });
    endpointsFixed = gapPlan.endpoints;
    teesFixed = gapPlan.tees;
    for (const upd of gapPlan.updates) {
      finalUpdates.set(upd._id, upd.c);
      const cur = working.get(upd._id);
      if (cur) cur.c = [...upd.c];
    }
  }

  let deleteIds = [];
  let protectedCount = 0;
  if (simplify && epsilon >= 0) {
    const simpPlan = planWallSimplification(working, { epsilon, types, levels });
    deleteIds = simpPlan.deleteIds;
    protectedCount = simpPlan.protectedCount;
    for (const upd of simpPlan.updates) {
      finalUpdates.set(upd._id, upd.c);
    }
  }

  const deletedSet = new Set(deleteIds);
  const updates = [];
  for (const [id, coords] of finalUpdates) {
    if (deletedSet.has(id)) continue;
    const orig = snapshot.get(id)?.c;
    if (orig && orig[0] === coords[0] && orig[1] === coords[1] && orig[2] === coords[2] && orig[3] === coords[3]) {
      continue;
    }
    updates.push({ _id: id, c: coords });
  }

  return {
    updates,
    deleteIds,
    stats: {
      total: snapshot.size,
      removed: deleteIds.length,
      updated: updates.length,
      afterCount: snapshot.size - deleteIds.length,
      endpointsFixed,
      teesFixed,
      protectedCount
    }
  };
}

const _undoSnapshots = new Map();

export async function optimizeSceneWalls(scene, opts = {}) {
  if (!scene) throw new Error("Scene is required.");
  const snapshot = buildSceneWallSnapshot(scene);
  const plan = planCombinedWallOptimization(snapshot, opts);
  if (opts.dryRun || (!plan.updates.length && !plan.deleteIds.length)) {
    return plan;
  }

  const updatedOriginals = plan.updates
    .map((u) => snapshot.get(u._id))
    .filter(Boolean)
    .map((w) => ({ _id: w._id, c: [...w.c] }));
  const deletedWalls = plan.deleteIds
    .map((id) => snapshot.get(id))
    .filter(Boolean)
    .map((w) => structuredClone(w));

  let didUpdate = false;
  let didDelete = false;
  try {
    if (plan.updates.length) {
      await scene.updateEmbeddedDocuments("Wall", plan.updates);
      didUpdate = true;
    }
    if (plan.deleteIds.length) {
      await scene.deleteEmbeddedDocuments("Wall", plan.deleteIds);
      didDelete = true;
    }
  } finally {
    if (didUpdate || didDelete) {
      _undoSnapshots.set(scene.id, {
        updatedOriginals: didUpdate ? updatedOriginals : [],
        deletedWalls: didDelete ? deletedWalls : []
      });
    }
  }
  return plan;
}

export async function undoWallOptimization(scene) {
  if (!scene?.id) return false;
  const entry = _undoSnapshots.get(scene.id);
  if (!entry || (!entry.updatedOriginals?.length && !entry.deletedWalls?.length)) return false;

  const existingIds = new Set(Array.from(scene.walls ?? []).map((w) => w.id ?? w._id).filter(Boolean));
  const toRecreate = entry.deletedWalls
    .filter((w) => !existingIds.has(w._id))
    .map((w) => structuredClone(w));
  if (toRecreate.length) {
    await scene.createEmbeddedDocuments("Wall", toRecreate, { keepId: true });
    for (const w of toRecreate) existingIds.add(w._id);
  }
  const toRevert = entry.updatedOriginals
    .filter((u) => existingIds.has(u._id))
    .map((u) => ({ _id: u._id, c: [...u.c] }));
  if (toRevert.length) {
    await scene.updateEmbeddedDocuments("Wall", toRevert);
  }
  _undoSnapshots.delete(scene.id);
  return true;
}

// ---------------------------------------------------------------------------
// GM DialogV2 with Live Preview
// ---------------------------------------------------------------------------

const openWallOptDialogs = new Set();

export async function openWallOptimizerDialog(scene) {
  if (!scene || !globalThis.game?.user?.isGM) return null;
  if (openWallOptDialogs.has(scene.id)) return null;
  openWallOptDialogs.add(scene.id);

  try {
    const DialogV2 = foundry.applications.api.DialogV2;
    const snapshot = buildSceneWallSnapshot(scene);

    const readOptsFromForm = (form) => ({
      epsilon: Math.max(0, Math.min(50, Number(form?.elements?.epsilon?.value ?? 4) || 0)),
      endpointRadius: Math.max(0, Math.min(30, Number(form?.elements?.gapRadius?.value ?? 4) || 0)),
      teeRadius: Math.max(0, Math.min(30, Number(form?.elements?.gapRadius?.value ?? 4) || 0)),
      repairGaps: Boolean(form?.elements?.repairGaps?.checked ?? true),
      simplify: Boolean(form?.elements?.simplify?.checked ?? true)
    });

    const formatPreview = (plan) => game.i18n.format("BOUNDLESS.WallOpt.Preview", {
      total: plan.stats.total,
      after: plan.stats.afterCount,
      removed: plan.stats.removed,
      gaps: plan.stats.endpointsFixed + plan.stats.teesFixed
    });

    const initialPlan = planCombinedWallOptimization(snapshot, {
      epsilon: 4,
      endpointRadius: 4,
      teeRadius: 4,
      repairGaps: true,
      simplify: true
    });

    const content = `
      <div class="boundless-baker-form">
        <p class="hint">${escapeHtml(game.i18n.format("BOUNDLESS.WallOpt.DialogBody", { scene: scene.name || scene.id }))}</p>
        <div class="form-group">
          <label>${escapeHtml(loc("BOUNDLESS.WallOpt.Simplify"))}</label>
          <div class="form-fields">
            <input type="checkbox" name="simplify" checked>
          </div>
        </div>
        <div class="form-group">
          <label>${escapeHtml(loc("BOUNDLESS.WallOpt.Epsilon"))}</label>
          <div class="form-fields">
            <input type="number" name="epsilon" value="4" min="0" max="50" step="1">
          </div>
          <p class="hint">${escapeHtml(loc("BOUNDLESS.WallOpt.EpsilonHint"))}</p>
        </div>
        <div class="form-group">
          <label>${escapeHtml(loc("BOUNDLESS.WallOpt.RepairGaps"))}</label>
          <div class="form-fields">
            <input type="checkbox" name="repairGaps" checked>
          </div>
        </div>
        <div class="form-group">
          <label>${escapeHtml(loc("BOUNDLESS.WallOpt.GapRadius"))}</label>
          <div class="form-fields">
            <input type="number" name="gapRadius" value="4" min="0" max="30" step="1">
          </div>
          <p class="hint">${escapeHtml(loc("BOUNDLESS.WallOpt.GapRadiusHint"))}</p>
        </div>
        <p class="boundless-wall-opt-summary">${escapeHtml(formatPreview(initialPlan))}</p>
      </div>
    `;

    const chosen = await DialogV2.wait({
      window: { title: loc("BOUNDLESS.WallOpt.DialogTitle"), icon: "fa-solid fa-wand-magic-sparkles" },
      position: { width: 440 },
      content,
      buttons: [
        {
          action: "apply",
          label: loc("BOUNDLESS.WallOpt.StartButton"),
          icon: "fa-solid fa-wand-magic-sparkles",
          default: true,
          callback: (_event, button) => readOptsFromForm(button.form)
        },
        {
          action: "cancel",
          label: loc("BOUNDLESS.Baker.CancelButton"),
          icon: "fa-solid fa-xmark",
          callback: () => null
        }
      ],
      render: (_event, dialog) => {
        const rootEl = dialog?.element;
        const form = rootEl?.querySelector?.("form");
        const summaryEl = rootEl?.querySelector?.(".boundless-wall-opt-summary");
        if (!form || !summaryEl) return;
        const updateSummary = () => {
          const plan = planCombinedWallOptimization(snapshot, readOptsFromForm(form));
          summaryEl.textContent = formatPreview(plan);
        };
        form.addEventListener("input", updateSummary);
        form.addEventListener("change", updateSummary);
      },
      rejectClose: false
    });

    if (!chosen) return null;
    const liveScene = game.scenes?.get?.(scene.id);
    if (!liveScene) return null;

    const result = await optimizeSceneWalls(liveScene, chosen);
    if (!result.updates.length && !result.deleteIds.length) {
      ui.notifications.info(loc("BOUNDLESS.WallOpt.NoChanges"));
      return result;
    }

    ui.notifications.info(game.i18n.format("BOUNDLESS.WallOpt.Done", {
      scene: liveScene.name,
      removed: result.stats.removed,
      gaps: result.stats.endpointsFixed + result.stats.teesFixed
    }));
    return result;
  } catch (err) {
    console.error(`${MODULE_ID} | Wall optimization failed:`, err);
    ui.notifications.error(game.i18n.format("BOUNDLESS.WallOpt.Failed", {
      error: err?.message || String(err)
    }));
    return null;
  } finally {
    openWallOptDialogs.delete(scene.id);
  }
}
