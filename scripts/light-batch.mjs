import {
  isTextureUsable,
  getLevelBaseElevation,
  getLevelRoofElevation,
  smoothstep,
  getEffectiveScale,
  buildEdgeThresholdPx,
  hasSpecOverlays,
  isPointUnderRoofSpec
} from "./utils.mjs";
import {
  loadLevelPolysFromDB,
  saveLevelPolysToDB,
  clearPolyCacheDB as clearPolyCacheStorage
} from "./poly-cache-db.mjs";

/**
 * Fast deterministic FNV-1a fingerprint of a level's wall/door geometry so persisted
 * IndexedDB shadow polygons auto-invalidate whenever the manifest walls change.
 */
export function hashLevelWallGeometry(sectors) {
  if (!sectors || typeof sectors !== "object") return "0";
  let h = 2166136261 >>> 0;
  let count = 0;
  const keys = Object.keys(sectors).sort();
  for (let ki = 0; ki < keys.length; ki++) {
    const sec = sectors[keys[ki]];
    if (!sec) continue;
    const wList = sec.w;
    if (wList?.length) {
      for (let i = 0; i < wList.length; i++) {
        const w = wList[i];
        count++;
        h = Math.imul(h ^ (w[0] | 0), 16777619) >>> 0;
        h = Math.imul(h ^ (w[1] | 0), 16777619) >>> 0;
        h = Math.imul(h ^ (w[2] | 0), 16777619) >>> 0;
        h = Math.imul(h ^ (w[3] | 0), 16777619) >>> 0;
        h = Math.imul(h ^ ((w[6] ?? 20) | 0), 16777619) >>> 0;
        h = Math.imul(h ^ ((w[8] ?? 0) | 0), 16777619) >>> 0;
        const th = w[9]?.threshold;
        if (th?.light) h = Math.imul(h ^ Math.round(th.light * 10), 16777619) >>> 0;
      }
    }
    const dList = sec.d;
    if (dList?.length) {
      for (let i = 0; i < dList.length; i++) {
        const d = dList[i];
        count++;
        h = Math.imul(h ^ (d[0] | 0), 16777619) >>> 0;
        h = Math.imul(h ^ (d[1] | 0), 16777619) >>> 0;
        h = Math.imul(h ^ (d[2] | 0), 16777619) >>> 0;
        h = Math.imul(h ^ (d[3] | 0), 16777619) >>> 0;
        h = Math.imul(h ^ ((d[4] ?? 1) | 0), 16777619) >>> 0;
        h = Math.imul(h ^ ((d[5] ?? 0) | 0), 16777619) >>> 0;
        const ex = d[6];
        if (ex) {
          h = Math.imul(h ^ ((ex.light ?? 20) | 0), 16777619) >>> 0;
          h = Math.imul(h ^ ((ex.dir ?? 0) | 0), 16777619) >>> 0;
          if (ex.threshold?.light) h = Math.imul(h ^ Math.round(ex.threshold.light * 10), 16777619) >>> 0;
        }
      }
    }
  }
  return `${count}:${h.toString(36)}`;
}

/**
 * Yield back to the browser event loop (preferring idle callback when available)
 * so background polygon prewarming never drops a frame.
 */
function yieldIdleSlice(timeoutMs = 50) {
  return new Promise((resolve) => {
    if (typeof globalThis.requestIdleCallback === "function") {
      globalThis.requestIdleCallback(() => resolve(), { timeout: timeoutMs });
    } else if (typeof globalThis.requestAnimationFrame === "function") {
      globalThis.requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });
}

function buildFallbackOuterBounds(worldPx, EdgeCls) {
  const w = Math.max(1000, Number(worldPx) || 100000);
  return [
    new EdgeCls({ x: 0, y: 0 }, { x: w, y: 0 }, { id: "ob_top", type: "outerBounds" }),
    new EdgeCls({ x: w, y: 0 }, { x: w, y: w }, { id: "ob_right", type: "outerBounds" }),
    new EdgeCls({ x: w, y: w }, { x: 0, y: w }, { id: "ob_bottom", type: "outerBounds" }),
    new EdgeCls({ x: 0, y: w }, { x: 0, y: 0 }, { id: "ob_left", type: "outerBounds" })
  ];
}

function indexEdgeByAabb(sectorEdges, fallbackSk, edge, simSectorPx) {
  if (simSectorPx > 0) {
    const sx0 = Math.max(0, Math.floor(Math.min(edge.a.x, edge.b.x) / simSectorPx));
    const sy0 = Math.max(0, Math.floor(Math.min(edge.a.y, edge.b.y) / simSectorPx));
    const sx1 = Math.max(0, Math.floor(Math.max(edge.a.x, edge.b.x) / simSectorPx));
    const sy1 = Math.max(0, Math.floor(Math.max(edge.a.y, edge.b.y) / simSectorPx));
    if ((sx1 - sx0) <= 16 && (sy1 - sy0) <= 16) {
      for (let sy = sy0; sy <= sy1; sy++) {
        for (let sx = sx0; sx <= sx1; sx++) {
          const tSk = `${sx}_${sy}`;
          let arr = sectorEdges.get(tSk);
          if (!arr) { arr = []; sectorEdges.set(tSk, arr); }
          arr.push(edge);
        }
      }
      return;
    }
    // For ultra-long walls (> 16 sectors), walk along the segment (O(steps)) so every crossed sector indexes the edge
    const steps = Math.min(256, Math.max(Math.abs(sx1 - sx0), Math.abs(sy1 - sy0)) * 2 + 1);
    const visited = new Set();
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const sx = Math.max(0, Math.floor((edge.a.x + (edge.b.x - edge.a.x) * t) / simSectorPx));
      const sy = Math.max(0, Math.floor((edge.a.y + (edge.b.y - edge.a.y) * t) / simSectorPx));
      const tSk = `${sx}_${sy}`;
      if (visited.has(tSk)) continue;
      visited.add(tSk);
      let arr = sectorEdges.get(tSk);
      if (!arr) { arr = []; sectorEdges.set(tSk, arr); }
      arr.push(edge);
    }
    return;
  }
  let arr = sectorEdges.get(fallbackSk);
  if (!arr) { arr = []; sectorEdges.set(fallbackSk, arr); }
  arr.push(edge);
}

function collectEdgesInRadius(sectorEdges, nativeEdges, lx, ly, dimPx, simSectorPx, fallbackSx, fallbackSy) {
  const out = nativeEdges.length ? nativeEdges.slice() : [];
  let sx0, sy0, sx1, sy1;
  if (simSectorPx > 0) {
    sx0 = Math.max(0, Math.floor((lx - dimPx) / simSectorPx));
    sy0 = Math.max(0, Math.floor((ly - dimPx) / simSectorPx));
    sx1 = Math.max(sx0, Math.floor((lx + dimPx) / simSectorPx));
    sy1 = Math.max(sy0, Math.floor((ly + dimPx) / simSectorPx));
    if ((sx1 - sx0) > 24 || (sy1 - sy0) > 24) {
      const cx = Math.floor(lx / simSectorPx);
      const cy = Math.floor(ly / simSectorPx);
      sx0 = Math.max(0, cx - 12); sy0 = Math.max(0, cy - 12);
      sx1 = cx + 12; sy1 = cy + 12;
    }
  } else {
    sx0 = fallbackSx - 1; sy0 = fallbackSy - 1;
    sx1 = fallbackSx + 1; sy1 = fallbackSy + 1;
  }
  const seen = (sx1 > sx0 || sy1 > sy0) ? new Set() : null;
  for (let sy = sy0; sy <= sy1; sy++) {
    for (let sx = sx0; sx <= sx1; sx++) {
      const arr = sectorEdges.get(`${sx}_${sy}`);
      if (!arr) continue;
      for (let i = 0; i < arr.length; i++) {
        const e = arr[i];
        if (seen) {
          if (seen.has(e)) continue;
          seen.add(e);
        }
        out.push(e);
      }
    }
  }
  return out;
}

function buildSectorEdgeMap(sectors, levelId, pxPerFt, EdgeCls, resolveWallFn = null, simSectorPx = 0) {
  const sectorEdges = new Map();
  for (const [sk, sec] of Object.entries(sectors || {})) {
    if (sec?.w) {
      for (let wi = 0; wi < sec.w.length; wi++) {
        const seg = resolveWallFn
          ? resolveWallFn(levelId, "w", sk, wi, sec.w[wi])
          : {
              c: sec.w[wi].slice(0, 4),
              move: sec.w[wi][4], sight: sec.w[wi][5], light: sec.w[wi][6], sound: sec.w[wi][7],
              dir: sec.w[wi][8] || 0, door: 0, ds: 0,
              threshold: sec.w[wi][9]?.threshold || null
            };
        if (!seg || seg.light === 0 || (seg.door && seg.ds === 1)) continue;
        const [x1, y1, x2, y2] = seg.c;
        const threshold = buildEdgeThresholdPx(seg.threshold, pxPerFt);
        const edge = new EdgeCls({ x: x1, y: y1 }, { x: x2, y: y2 }, {
          id: `bw_${levelId}_${sk}_${wi}`, type: "wall",
          move: seg.move, sight: seg.sight, light: seg.light, darkness: seg.darkness ?? seg.light, sound: seg.sound, direction: seg.dir || 0,
          ...(threshold ? { threshold } : {})
        });
        indexEdgeByAabb(sectorEdges, sk, edge, simSectorPx);
      }
    }
    if (sec?.d) {
      for (let di = 0; di < sec.d.length; di++) {
        const rawD = sec.d[di];
        const ex = rawD[6] && typeof rawD[6] === "object" ? rawD[6] : null;
        const seg = resolveWallFn
          ? resolveWallFn(levelId, "d", sk, di, rawD)
          : {
              c: rawD.slice(0, 4),
              move: ex?.move ?? 20, sight: ex?.sight ?? 20, light: ex?.light ?? 20, sound: ex?.sound ?? 20,
              dir: ex?.dir || 0, door: rawD[4] || 1, ds: rawD[5] || 0,
              threshold: ex?.threshold || null
            };
        if (!seg || seg.light === 0 || (seg.door && seg.ds === 1)) continue;
        const [x1, y1, x2, y2] = seg.c;
        const threshold = buildEdgeThresholdPx(seg.threshold, pxPerFt);
        const edge = new EdgeCls({ x: x1, y: y1 }, { x: x2, y: y2 }, {
          id: `bd_${levelId}_${sk}_${di}`, type: "wall",
          move: seg.move, sight: seg.sight, light: seg.light, darkness: seg.darkness ?? seg.light, sound: seg.sound, direction: seg.dir || 0,
          ...(threshold ? { threshold } : {})
        });
        indexEdgeByAabb(sectorEdges, sk, edge, simSectorPx);
      }
    }
  }
  return sectorEdges;
}

function createLocalFakeLevel(level, worldPx, levelId, EdgeCls, customOuterBounds = null) {
  const emptyRect = new PIXI.Rectangle(-1e9, -1e9, 1, 1);
  let outerBounds = customOuterBounds ? customOuterBounds.slice() : [];
  let innerBounds = [];
  if (!customOuterBounds && level?.edges?.getEdges) {
    outerBounds = Array.from(
      level.edges.getEdges(emptyRect, { includeOuterBounds: true, includeInnerBounds: false })
    ).filter(e => e.type === "outerBounds").map(e => e.clone());
    innerBounds = Array.from(
      level.edges.getEdges(emptyRect, { includeOuterBounds: false, includeInnerBounds: true })
    ).filter(e => e.type === "innerBounds").map(e => e.clone());
  }
  if (!outerBounds.length) {
    outerBounds = buildFallbackOuterBounds(worldPx, EdgeCls);
  }

  const localEdgeStore = {
    _list: [],
    getEdges(bbox, { includeInnerBounds = false, includeOuterBounds = true, collisionTest, collisionTestBounds = false } = {}) {
      const out = new Set();
      for (const e of this._list) {
        if (bbox && (Math.max(e.a.x, e.b.x) < bbox.x || Math.min(e.a.x, e.b.x) > bbox.right ||
            Math.max(e.a.y, e.b.y) < bbox.y || Math.min(e.a.y, e.b.y) > bbox.bottom)) continue;
        if (!collisionTest || collisionTest(e)) out.add(e);
      }
      const boundsTest = collisionTestBounds ? collisionTest : null;
      if (includeInnerBounds) {
        for (const inner of innerBounds) {
          if (!boundsTest || boundsTest(inner)) out.add(inner);
        }
      }
      if (includeOuterBounds) {
        for (const outer of outerBounds) {
          if (!boundsTest || boundsTest(outer)) out.add(outer);
        }
      }
      if (out.size > 1 && EdgeCls.identifyEdgeIntersections) {
        EdgeCls.identifyEdgeIntersections(out, levelId);
      }
      return out;
    }
  };
  const fakeLevel = level
    ? Object.create(level, { edges: { value: localEdgeStore, enumerable: true } })
    : { id: levelId, edges: localEdgeStore };
  return { localEdgeStore, fakeLevel };
}

function appendLightGeometry(bufs, lx, ly, dimPx, ratio, effAlpha, phase, r, g, b, shaderAtt, style, offsets) {
  const pushV = (ox, oy) => {
    bufs.centersArr.push(lx, ly);
    bufs.offsetsArr.push(ox, oy);
    bufs.paramsArr.push(dimPx, ratio, effAlpha, phase);
    bufs.colorsArr.push(r, g, b);
    bufs.stylesArr.push(shaderAtt, style.luminosity, style.speed, style.intensity);
    return bufs.vertCursor++;
  };
  if (offsets && offsets.length >= 6) {
    const nPts = offsets.length >> 1;
    const cIdx = pushV(0, 0);
    const rStart = bufs.vertCursor;
    for (let i = 0; i < nPts; i++) pushV(offsets[i * 2], offsets[i * 2 + 1]);
    for (let i = 0; i < nPts; i++) bufs.indicesArr.push(cIdx, rStart + i, rStart + ((i + 1) % nPts));
  } else {
    const v0 = pushV(-1, -1);
    const v1 = pushV(1, -1);
    const v2 = pushV(1, 1);
    const v3 = pushV(-1, 1);
    bufs.indicesArr.push(v0, v1, v2, v0, v2, v3);
  }
}

function isPointInsideTileSpec(px, py, tSpec) {
  const rawW = tSpec?.w || 0;
  const rawH = tSpec?.h || 0;
  if (rawW <= 0 || rawH <= 0) return false;
  const sx = Number.isFinite(tSpec.scaleX) && tSpec.scaleX !== 0 ? tSpec.scaleX : 1;
  const sy = Number.isFinite(tSpec.scaleY) && tSpec.scaleY !== 0 ? tSpec.scaleY : 1;
  const w = rawW * Math.abs(sx);
  const h = rawH * Math.abs(sy);
  const rawAx = tSpec.anchorX != null ? tSpec.anchorX : 0.5;
  const rawAy = tSpec.anchorY != null ? tSpec.anchorY : 0.5;
  const ax = sx < 0 ? (1 - rawAx) : rawAx;
  const ay = sy < 0 ? (1 - rawAy) : rawAy;
  const pivX = tSpec.anchorX == null ? (tSpec.x + rawW * 0.5) : tSpec.x;
  const pivY = tSpec.anchorY == null ? (tSpec.y + rawH * 0.5) : tSpec.y;
  const dx = px - pivX;
  const dy = py - pivY;
  const rot = tSpec.rot || 0;
  let lx = dx;
  let ly = dy;
  if (rot) {
    const rad = (-rot * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    lx = dx * c - dy * s;
    ly = dx * s + dy * c;
  }
  return lx >= -ax * w && lx <= (1 - ax) * w && ly >= -ay * h && ly <= (1 - ay) * h;
}

export function isLightIndoor(lx, ly, elevation, topElev, overlays, sectors, allLevelSectors, simSectorPx, fallbackSx, fallbackSy, tiles = null) {
  const hasOv = hasSpecOverlays(overlays);
  const hasTiles = Array.isArray(tiles) && tiles.length > 0;
  if (elevation >= topElev || (!hasOv && !hasTiles)) return false;
  const lsx = simSectorPx > 0 ? Math.floor(lx / simSectorPx) : fallbackSx;
  const lsy = simSectorPx > 0 ? Math.floor(ly / simSectorPx) : fallbackSy;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const nsk = `${lsx + dx}_${lsy + dy}`;
      const sec = sectors[nsk] || allLevelSectors?.[nsk];
      if (hasOv) {
        const oList = sec?.o;
        if (oList?.length) {
          for (const oid of oList) {
            if (isPointUnderRoofSpec(lx, ly, overlays[oid])) return true;
          }
        }
      }
      if (hasTiles) {
        const tList = sec?.t;
        if (tList?.length) {
          for (const tid of tList) {
            const t = tiles[tid];
            if (!t || t.hidden || t.minZ === undefined || !t.restrictsLight) continue;
            const tElev = Number.isFinite(t.elevation) ? t.elevation : topElev;
            if (elevation >= tElev) continue;
            if (isPointInsideTileSpec(lx, ly, t)) return true;
          }
        }
      }
    }
  }
  return false;
}

function computeSingleLightPoly(lx, ly, dimPx, angle, rotation, useWalls, localEdges, fakeLevel, CSP) {
  let hasNearbyWall = false;
  if (useWalls) {
    for (const e of localEdges) {
      if (Math.max(e.a.x, e.b.x) >= lx - dimPx && Math.min(e.a.x, e.b.x) <= lx + dimPx &&
          Math.max(e.a.y, e.b.y) >= ly - dimPx && Math.min(e.a.y, e.b.y) <= ly + dimPx) {
        hasNearbyWall = true;
        break;
      }
    }
  }
  let offsets = null;
  if ((useWalls && hasNearbyWall) || angle < 360) {
    const poly = new CSP();
    poly.initialize({ x: lx, y: ly }, {
      type: "light",
      level: fakeLevel,
      edgeTypes: { wall: useWalls },
      radius: dimPx,
      angle,
      rotation,
      density: 32,
      hasLimitedRadius: true,
      useThreshold: true
    });
    poly.compute();
    const pts = poly.points;
    const nPts = pts.length >> 1;
    if (nPts >= 3) {
      offsets = new Float32Array(nPts * 2);
      const invR = 1 / dimPx;
      for (let i = 0; i < nPts; i++) {
        let ox = (pts[i * 2] - lx) * invR;
        let oy = (pts[i * 2 + 1] - ly) * invR;
        const len = Math.hypot(ox, oy);
        if (len > 1.001) {
          ox /= len;
          oy /= len;
        }
        offsets[i * 2] = ox;
        offsets[i * 2 + 1] = oy;
      }
    }
  }
  return { offsets, hasNearbyWall };
}

/**
 * Precompute compact wall-shadowed light polygons for a level manifest spec (`spec.bakedPolys`)
 * so every first-time player loads the scene with zero `ClockwiseSweepPolygon` raycasts.
 */
export function computeLevelBakedPolys(spec, pxPerFt, { level = null, maxLights = 2500 } = {}) {
  const sectors = spec?.sectors;
  const EdgeCls = globalThis.foundry?.canvas?.geometry?.edges?.Edge;
  const CSP = globalThis.foundry?.canvas?.geometry?.ClockwiseSweepPolygon;
  if (!sectors || !EdgeCls || !CSP || !Number.isFinite(pxPerFt) || pxPerFt <= 0) return null;

  let totalLights = 0;
  for (const sec of Object.values(sectors)) {
    totalLights += sec?.l?.length || 0;
    if (totalLights > maxLights) return null;
  }
  if (totalLights === 0) return null;

  const levelId = level?.id || "baked";
  const simSectorPx = spec.simSectorPx || ((spec.worldPx && spec.simGrid) ? (spec.worldPx / spec.simGrid) : 0);
  const sectorEdges = buildSectorEdgeMap(sectors, levelId, pxPerFt, EdgeCls, null, simSectorPx);
  const { localEdgeStore, fakeLevel } = createLocalFakeLevel(level, spec.worldPx || 100000, levelId, EdgeCls);
  const polys = {};

  for (const [sk, sec] of Object.entries(sectors)) {
    if (!sec?.l?.length) continue;
    const [sx, sy] = sk.split("_").map(Number);
    const localEdges = collectEdgesInRadius(sectorEdges, [], (sx + 0.5) * (simSectorPx || 1), (sy + 0.5) * (simSectorPx || 1), simSectorPx || 1, 0, sx, sy);

    for (let li = 0; li < sec.l.length; li++) {
      const raw = sec.l[li];
      const extra = raw[8] && typeof raw[8] === "object" ? raw[8] : null;
      if (extra?.hidden) continue;
      const lx = raw[0], ly = raw[1];
      const dimPx = Math.max(raw[2] || 0, raw[3] || 0) * pxPerFt;
      const angle = extra?.angle ?? 360;
      const rotation = extra?.rotation ?? 0;
      const useWalls = extra?.walls !== false;
      if (dimPx <= 0 || angle <= 0) continue;

      const lightEdges = (simSectorPx > 0 && (dimPx > simSectorPx || Math.floor(lx / simSectorPx) !== sx || Math.floor(ly / simSectorPx) !== sy))
        ? collectEdgesInRadius(sectorEdges, [], lx, ly, dimPx, simSectorPx, sx, sy)
        : localEdges;
      localEdgeStore._list = lightEdges;

      const { offsets } = computeSingleLightPoly(lx, ly, dimPx, angle, rotation, useWalls, lightEdges, fakeLevel, CSP);
      if (offsets && offsets.length >= 6) {
        const compact = new Array(offsets.length);
        for (let i = 0; i < offsets.length; i++) {
          compact[i] = Math.round(offsets[i] * 1000) / 1000;
        }
        polys[`${sk}_${li}`] = compact;
      }
    }
  }

  return {
    wg: hashLevelWallGeometry(sectors),
    pxPerFt: Math.round(pxPerFt * 1000) / 1000,
    polys
  };
}

export const LIGHT_PAD_WORLD_PX = 900; // > max 40ft (800px) light radius so lights never pop on viewport edge
export const FOUNDRY_DEFAULT_ATTENUATION = 0.277992; // Exact Foundry v14 computedAttenuation for data.attenuation = 0.5
export function computeShaderAttenuation(att = 0.5) {
  const a = Math.max(0, Math.min(1, Number.isFinite(att) ? att : 0.5));
  return (1 - Math.cos(Math.PI * Math.pow(a, 1.5))) * 0.5;
}

export function extractLightStyle(src) {
  const s = src && typeof src === "object" ? src : null;
  const num = (v, fb) => (v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : fb);
  return {
    speed: num(s?.speed, 3),
    intensity: num(s?.intensity, 3),
    attenuation: num(s?.attenuation, 0.5),
    luminosity: num(s?.luminosity, 0.5),
    coloration: (s?.coloration !== undefined && s?.coloration !== null && Number.isFinite(Number(s.coloration)))
      ? Number(s.coloration)
      : null
  };
}

const PULSE_ANIM_TYPES = new Set([
  "pulse", "reactivepulse", "wave", "witchwave", "bewitchingwave",
  "emanation", "energy", "grid", "forcegrid", "siren",
  "hexa", "ghost", "fog", "fairy", "starlight", "smokepatch"
]);
const ROTATE_ANIM_TYPES = new Set([
  "sunburst", "revolving", "vortex", "dome", "roiling",
  "radialrainbow", "rainbowswirl", "swirlingrainbow"
]);
const CHROMA_ANIM_TYPES = new Set(["chroma", "rainbow"]);

/**
 * Average coloration fill factor of Foundry's procedural animated coloration shaders.
 * Pattern shaders like `energy` (`voronoi3d` raised to `c.x^3`) leave ~85-90% of the disk black,
 * so drawing them at full 1.0 solid fill in `MegaLightBatch` causes a jarring brightness drop
 * whenever a door opens and nearby lights promote to native `PointLightSource`.
 */
const PATTERN_ANIM_COLOR_GAIN = {
  energy: 0.16,
  grid: 0.22,
  forcegrid: 0.22,
  starlight: 0.24,
  smokepatch: 0.35,
  fog: 0.38,
  witchwave: 0.42,
  bewitchingwave: 0.42,
  fairy: 0.40,
  ghost: 0.42,
  emanation: 0.40,
  hexa: 0.38,
  dome: 0.45,
  revolving: 0.55,
  siren: 0.58,
  vortex: 0.52,
  sunburst: 0.65,
  rainbowswirl: 0.60,
  radialrainbow: 0.62
};

export function getAnimColorationGain(anim) {
  if (!anim) return 1.0;
  if (globalThis.canvas?.effects?.animateLightSources === false) return 1.0;
  const key = String(anim).trim().toLowerCase();
  return PATTERN_ANIM_COLOR_GAIN[key] ?? 1.0;
}

/**
 * Encode animation mode and per-light phase offset into the single `aParams.w` float:
 *  - `< -1.5`      : macro orbital glow
 *  - `-1.5 .. <0`  : static light (no animation)
 *  - `0 .. <1000`  : Mode 0 — torch/flame flickering
 *  - `1000.. <2000`: Mode 1 — pulse/wave sinusoidal breathing
 *  - `2000.. <3000`: Mode 2 — rotating rays inside shadowed polygon (sunburst/vortex/revolving)
 *  - `3000.. <4000`: Mode 3 — chroma/rainbow hue rotation
 *  - `4000.. <5000`: Mode 4 — rotating directional spotlight cone (`angle < 360`, no walls blocking rotation)
 */
export function encodeLightAnimPhase(anim, basePhase = 0, canRotateCone = false) {
  if (!anim) return -1.0;
  const type = String(anim).trim().toLowerCase();
  if (!type) return -1.0;
  const ph = Math.abs(Number(basePhase) || 0) % 100.0;
  if (CHROMA_ANIM_TYPES.has(type)) return 3000.0 + ph;
  if (ROTATE_ANIM_TYPES.has(type)) return (canRotateCone ? 4000.0 : 2000.0) + ph;
  if (PULSE_ANIM_TYPES.has(type)) return 1000.0 + ph;
  return ph;
}

export const LIGHT_BATCH_VERT = `
precision highp float;

attribute vec2 aCenter;
attribute vec2 aOffset;   // Normalized local offset from center in dimPx units
attribute vec4 aParams;   // x: dimPx, y: ratio, z: alpha, w: encoded anim mode + phase (< 0 static, < -1.5 macro)
attribute vec3 aColor;
attribute vec4 aStyle;    // x: attenuation, y: luminosity, z: speed, w: intensity
attribute float aWeight;
attribute float aDepthElev; // Mapped Foundry depthElevation [0..1] for multi-level floor occlusion

uniform mat3 translationMatrix;
uniform mat3 projectionMatrix;
uniform vec2 uScreenDimensions;
uniform float uTime;
uniform float uStageScale;
uniform float uMinScreenRadius;
uniform vec2 uBakedRoofOrigin;
uniform vec2 uBakedRoofRegion;

varying vec2 vOffset;
varying vec2 vSamplerUvs;
varying vec2 vRoofUv;
varying vec3 vColor;
varying float vRatio;
varying float vColorAlpha;
varying float vWeight;
varying float vDepthElev;
varying float vIsMacro;
varying float vAttenuation;
varying float vLuminosity;
varying float vAnimRot;
varying float vAnimAmp;

vec3 rotateHue(vec3 col, float angle) {
  const vec3 k = vec3(0.57735027);
  float c = cos(angle);
  return clamp(col * c + cross(k, col) * sin(angle) + k * dot(k, col) * (1.0 - c), 0.0, 1.0);
}

void main() {
  if (aWeight <= 0.001 || aParams.x <= 0.0) {
    vWeight = 0.0;
    vColorAlpha = 0.0;
    vOffset = vec2(2.0);
    vSamplerUvs = vec2(0.0);
    vRoofUv = vec2(0.0);
    vColor = vec3(0.0);
    vRatio = 0.5;
    vDepthElev = 1.0;
    vIsMacro = 0.0;
    vAttenuation = 0.5;
    vLuminosity = 0.5;
    vAnimRot = 0.0;
    vAnimAmp = 0.0;
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  float effectiveRadius = max(aParams.x, uMinScreenRadius / max(uStageScale, 0.001));
  vec2 effOffset = aOffset;
  vec3 effColor = aColor;
  float pulse = 1.0;
  float effRatio = aParams.y;
  float animRot = 0.0;
  float animAmp = 0.0;

  if (uTime >= 0.0) {
    if (aParams.w >= 4000.0) {
      // Mode 4: Rotating internal rays inside directional cone (preserve configured cone rotation)
      float ph = aParams.w - 4000.0;
      animRot = uTime * (max(aStyle.z, 0.0) * 0.35) + ph;
      animAmp = clamp(aStyle.w * 0.08, 0.0, 0.85);
      pulse = 0.85 + animAmp * 0.15 * sin(animRot);
    } else if (aParams.w >= 3000.0) {
      // Mode 3: Chroma / Rainbow hue cycle
      float ph = aParams.w - 3000.0;
      float ang = uTime * (max(aStyle.z, 0.0) * 0.45) + ph;
      effColor = rotateHue(aColor, ang);
      float amp = clamp(aStyle.w * 0.05, 0.0, 0.4);
      pulse = 0.82 + amp * (0.5 + 0.5 * sin(ang * 2.0));
    } else if (aParams.w >= 2000.0) {
      // Mode 2: Rotating angular rays inside shadowed polygon (sunburst / vortex / revolving)
      float ph = aParams.w - 2000.0;
      animRot = uTime * (max(aStyle.z, 0.0) * 0.35) + ph;
      animAmp = clamp(aStyle.w * 0.08, 0.0, 0.85);
      pulse = 0.82 + animAmp * 0.15 * sin(animRot);
    } else if (aParams.w >= 1000.0) {
      // Mode 1: Smooth pulse / wave breathing
      float ph = aParams.w - 1000.0;
      float t = uTime * (max(aStyle.z, 0.0) * 0.55) + ph;
      float amp = clamp(aStyle.w * 0.085, 0.0, 0.85);
      float wave = 0.5 + 0.5 * sin(t);
      pulse = clamp(0.86 - amp * 0.65, 0.2, 0.95) + wave * amp * 0.65;
      effRatio = aParams.y > 0.001 ? clamp(aParams.y * (1.0 - amp * 0.35) + wave * amp * 0.35, 0.0, 1.0) : 0.0;
    } else if (aParams.w >= 0.0) {
      // Mode 0: Match Foundry v14 Torch flickering with per-light speed & intensity
      float t = uTime * (max(aStyle.z, 0.0) * 0.6) + aParams.w;
      float s = 0.5
        + 0.28 * sin(t)
        + 0.14 * sin(t * 2.37 + 1.1)
        + 0.08 * sin(t * 4.13 + 2.7);
      float amp = clamp(aStyle.w * 0.09, 0.0, 0.9);
      float pulseBase = clamp(0.82 - amp, 0.15, 0.95);
      float n = clamp(s, 0.0, 1.0) * amp;
      pulse = pulseBase + n;
      effRatio = aParams.y > 0.001 ? clamp(aParams.y * (1.0 - amp * 0.37) + n * 0.222, 0.0, 1.0) : 0.0;
    }
  }

  vec2 worldPos = aCenter + effOffset * effectiveRadius;
  vec3 tPos = translationMatrix * vec3(worldPos, 1.0);

  vOffset = effOffset;
  vSamplerUvs = tPos.xy / uScreenDimensions;
  vRoofUv = (worldPos - uBakedRoofOrigin) / max(uBakedRoofRegion, vec2(1.0));
  vColor = effColor;
  vRatio = effRatio;
  vColorAlpha = aParams.z * 2.0 * pulse * aWeight;
  vWeight = aWeight;
  vDepthElev = aDepthElev;
  vIsMacro = aParams.w < -1.5 ? 1.0 : 0.0;
  vAttenuation = aStyle.x;
  vLuminosity = aStyle.y;
  vAnimRot = animRot;
  vAnimAmp = animAmp;

  gl_Position = vec4((projectionMatrix * tPos).xy, 0.0, 1.0);
}
`;

export const LIGHT_ILLUM_FRAG = `
precision highp float;

uniform sampler2D uDarknessLevelTexture;
uniform bool uHasDarknessTexture;
uniform sampler2D uDepthTexture;
uniform bool uUseDepthTexture;
uniform sampler2D uBakedRoofMask;
uniform bool uUseBakedRoofMask;
uniform bool uBakedRoofRepeat;
uniform vec3 uStaticBg;
uniform vec3 uStaticBright;
uniform vec3 uStaticDim;
uniform vec3 uAmbientDaylight;
uniform vec3 uAmbientDarkness;
uniform vec3 uAmbientBrightest;
uniform vec4 uWeights;

varying vec2 vOffset;
varying vec2 vSamplerUvs;
varying vec2 vRoofUv;
uniform float uSsSoftEdge;
uniform float uSsPhotoStrength;

varying vec3 vColor;
varying float vRatio;
varying float vColorAlpha;
varying float vWeight;
varying float vDepthElev;
varying float vIsMacro;
varying float vAttenuation;
varying float vLuminosity;
varying float vAnimRot;
varying float vAnimAmp;

vec3 switchColor(vec3 innerColor, vec3 outerColor, float dist, float ratio, float att) {
  float effAtt = max(att, max(uSsSoftEdge, uSsPhotoStrength));
  float attStr = effAtt * 0.7;
  float lowerEdge = 0.99 - attStr;
  float upperEdge = 1.01 + attStr;
  float t = smoothstep(ratio * lowerEdge, clamp(ratio * upperEdge, 0.0001, 1.0), dist);
  if (uSsPhotoStrength > 0.001) {
    float pBlend = smoothstep(max(0.0, ratio * 0.35), min(1.0, ratio + 0.45 * (1.0 - ratio) + 0.15), dist);
    t = mix(t, pBlend, uSsPhotoStrength * 0.75);
  }
  return mix(innerColor, outerColor, t);
}

float computeLightFalloff(float dist, float ratio, float att) {
  float vanillaFall = (att > 0.0001) ? (1.0 - smoothstep(1.0 - att, 1.0, dist)) : 1.0;
  if ((uSsSoftEdge <= 0.001) && (uSsPhotoStrength <= 0.001)) return vanillaFall;
  float effAtt = max(att, uSsSoftEdge * 0.85);
  float softOuter = (effAtt > 0.001) ? smoothstep(1.0, max(0.0, 1.0 - effAtt), dist) : 1.0;
  float targetFall = softOuter;
  if (uSsPhotoStrength > 0.001) {
    float k = mix(0.4, 2.2, uSsPhotoStrength);
    float invMax = 1.0 / (1.0 + k);
    float invSq = clamp((1.0 / (1.0 + k * dist * dist) - invMax) / (1.0 - invMax), 0.0, 1.0);
    float taper = smoothstep(1.0, 0.86, dist);
    float photo = invSq * taper;
    float coreBoost = smoothstep(min(1.0, ratio + 0.45), 0.0, dist);
    photo = mix(photo, max(photo, softOuter), 0.48 * coreBoost);
    targetFall = mix(softOuter, photo, uSsPhotoStrength * 0.75);
  }
  float ssBlend = clamp(max(uSsSoftEdge, uSsPhotoStrength), 0.0, 1.0);
  return mix(vanillaFall, targetFall, ssBlend);
}

void main() {
  if (vWeight <= 0.001) discard;
  float distSq = dot(vOffset, vOffset);
  if (distSq >= 1.0) discard;
  float dist = sqrt(distSq);

  float depthMask = 1.0;
  bool aboveBakedRoof = vDepthElev > 2.0;
  float depthElev = aboveBakedRoof ? (vDepthElev - 10.0) : vDepthElev;
  if (uUseDepthTexture && vIsMacro < 0.5) {
    vec4 depthColor = texture2D(uDepthTexture, vSamplerUvs);
    depthMask = step(depthColor.g - (0.5 / 255.0), depthElev)
              * step(depthElev, (254.5 / 255.0) - depthColor.r);
    if (depthMask <= 0.001) discard;
  }
  if (uUseBakedRoofMask && vIsMacro < 0.5 && !aboveBakedRoof) {
    vec2 rawRoofUv = vRoofUv;
    bool inRoofBounds = uBakedRoofRepeat || (rawRoofUv.x >= 0.0 && rawRoofUv.x <= 1.0 && rawRoofUv.y >= 0.0 && rawRoofUv.y <= 1.0);
    if (inRoofBounds) {
      vec2 roofUv = uBakedRoofRepeat ? fract(rawRoofUv) : rawRoofUv;
      float roofAlpha = texture2D(uBakedRoofMask, roofUv).a;
      depthMask *= (1.0 - smoothstep(0.45, 0.72, roofAlpha));
      if (depthMask <= 0.001) discard;
    }
  }

  vec3 bg;
  vec3 brightCol;
  vec3 dimCol;
  if (uHasDarknessTexture) {
    float darkness = texture2D(uDarknessLevelTexture, vSamplerUvs).r;
    bg = mix(uAmbientDaylight, uAmbientDarkness, darkness);
    brightCol = max(bg, mix(bg, uAmbientBrightest, uWeights.w * vWeight));
    dimCol = max(bg, mix(bg, brightCol, uWeights.z));
  } else {
    bg = uStaticBg;
    brightCol = vWeight >= 0.999 ? uStaticBright : mix(bg, uStaticBright, vWeight);
    dimCol = vWeight >= 0.999 ? uStaticDim : mix(bg, brightCol, uWeights.z);
  }

  vec3 outCol;
  if (vIsMacro > 0.5) {
    // Soft Gaussian orbital settlement glow (never a harsh spotlight disc over forests/lakes)
    float macroFalloff = exp(-3.6 * dist * dist) * (1.0 - smoothstep(0.72, 1.0, dist));
    outCol = mix(bg, dimCol, macroFalloff * 0.65 * vWeight);
  } else {
    float att = clamp(vAttenuation, 0.0, 1.0);
    vec3 finalCol = switchColor(brightCol, dimCol, dist, vRatio, att);
    float rayMod = 1.0;
    if (vAnimAmp > 0.001) {
      float ang = atan(vOffset.y, vOffset.x);
      rayMod = 1.0 - vAnimAmp * 0.45 * (0.5 - 0.5 * sin(ang * 6.0 - vAnimRot));
    }
    float edgeFade = computeLightFalloff(dist, vRatio, att) * depthMask * rayMod;
    if (vLuminosity < 0.0) {
      float darkScale = clamp(-vLuminosity * 2.0, 0.0, 1.0);
      outCol = mix(bg, vec3(0.0), clamp(edgeFade * darkScale, 0.0, 1.0));
    } else if (vLuminosity > 0.5) {
      vec3 boostedCol = clamp(finalCol * (1.0 + (vLuminosity - 0.5) * 1.4), 0.0, 1.0);
      outCol = mix(bg, boostedCol, clamp(edgeFade, 0.0, 1.0));
    } else {
      float lumScale = clamp(vLuminosity * 2.0, 0.0, 1.0);
      outCol = mix(bg, finalCol, clamp(edgeFade * lumScale, 0.0, 1.0));
    }
  }

  gl_FragColor = vec4(outCol, 1.0);
}
`;

export const LIGHT_COLOR_FRAG = `
precision highp float;

uniform sampler2D uPrimaryTexture;
uniform bool uHasPrimaryTexture;
uniform sampler2D uDepthTexture;
uniform bool uUseDepthTexture;
uniform sampler2D uBakedRoofMask;
uniform bool uUseBakedRoofMask;
uniform bool uBakedRoofRepeat;
uniform float uMacroLift;
uniform float uSsSoftEdge;
uniform float uSsPhotoStrength;

varying vec2 vOffset;
varying vec2 vSamplerUvs;
varying vec2 vRoofUv;
varying vec3 vColor;
varying float vRatio;
varying float vColorAlpha;
varying float vWeight;
varying float vDepthElev;
varying float vIsMacro;
varying float vAttenuation;
varying float vLuminosity;
varying float vAnimRot;
varying float vAnimAmp;

const vec3 BT709 = vec3(0.2126, 0.7152, 0.0722);
float perceivedBrightness(vec3 c) { return sqrt(dot(BT709, c * c)); }

float computeColorFalloff(float dist, float ratio, float att) {
  float vanillaFall = (att > 0.0001) ? (1.0 - smoothstep(1.0 - att, 1.0, dist)) : 1.0;
  if ((uSsSoftEdge <= 0.001) && (uSsPhotoStrength <= 0.001)) return vanillaFall;
  float effAtt = max(att, uSsSoftEdge * 0.85);
  float softOuter = (effAtt > 0.001) ? smoothstep(1.0, max(0.0, 1.0 - effAtt), dist) : 1.0;
  float targetFall = softOuter;
  if (uSsPhotoStrength > 0.001) {
    float k = mix(0.4, 2.2, uSsPhotoStrength);
    float invMax = 1.0 / (1.0 + k);
    float invSq = clamp((1.0 / (1.0 + k * dist * dist) - invMax) / (1.0 - invMax), 0.0, 1.0);
    float taper = smoothstep(1.0, 0.86, dist);
    float photo = invSq * taper;
    float coreBoost = smoothstep(min(1.0, ratio + 0.45), 0.0, dist);
    photo = mix(photo, max(photo, softOuter), 0.48 * coreBoost);
    targetFall = mix(softOuter, photo, uSsPhotoStrength * 0.75);
  }
  float ssBlend = clamp(max(uSsSoftEdge, uSsPhotoStrength), 0.0, 1.0);
  return mix(vanillaFall, targetFall, ssBlend);
}

void main() {
  if (vColorAlpha <= 0.001 || dot(vColor, vColor) <= 0.0001) discard;
  float distSq = dot(vOffset, vOffset);
  if (distSq >= 1.0) discard;
  float dist = sqrt(distSq);

  float depthMask = 1.0;
  bool aboveBakedRoof = vDepthElev > 2.0;
  float depthElev = aboveBakedRoof ? (vDepthElev - 10.0) : vDepthElev;
  if (uUseDepthTexture && vIsMacro < 0.5) {
    vec4 depthColor = texture2D(uDepthTexture, vSamplerUvs);
    depthMask = step(depthColor.g - (0.5 / 255.0), depthElev)
              * step(depthElev, (254.5 / 255.0) - depthColor.r);
    if (depthMask <= 0.001) discard;
  }
  if (uUseBakedRoofMask && vIsMacro < 0.5 && !aboveBakedRoof) {
    vec2 rawRoofUv = vRoofUv;
    bool inRoofBounds = uBakedRoofRepeat || (rawRoofUv.x >= 0.0 && rawRoofUv.x <= 1.0 && rawRoofUv.y >= 0.0 && rawRoofUv.y <= 1.0);
    if (inRoofBounds) {
      vec2 roofUv = uBakedRoofRepeat ? fract(rawRoofUv) : rawRoofUv;
      float roofAlpha = texture2D(uBakedRoofMask, roofUv).a;
      depthMask *= (1.0 - smoothstep(0.45, 0.72, roofAlpha));
      if (depthMask <= 0.001) discard;
    }
  }

  vec3 baseRgb = uHasPrimaryTexture ? texture2D(uPrimaryTexture, vSamplerUvs).rgb : vec3(0.5);
  float reflection = perceivedBrightness(baseRgb);
  // Gently prevent dark roofs from completely eating distant city glow on extreme macro zoom (<0.14)
  reflection = mix(reflection, max(reflection, 0.38), uMacroLift);

  float edgeFade;
  if (vIsMacro > 0.5) {
    edgeFade = exp(-3.6 * dist * dist) * (1.0 - smoothstep(0.72, 1.0, dist)) * 0.55;
  } else {
    float att = clamp(vAttenuation, 0.0, 1.0);
    float rayMod = 1.0;
    if (vAnimAmp > 0.001) {
      float ang = atan(vOffset.y, vOffset.x);
      rayMod = 1.0 - vAnimAmp * 0.45 * (0.5 - 0.5 * sin(ang * 6.0 - vAnimRot));
    }
    edgeFade = computeColorFalloff(dist, vRatio, att) * depthMask * rayMod;
  }
  float lumGain = 1.0 + max(0.0, vLuminosity - 0.5);
  vec3 outCol = vColor * vColorAlpha * reflection * edgeFade * lumGain;

  gl_FragColor = vec4(outCol, 1.0);
}
`;

const _colorRgbCache = new Map();
function resolveColorRgb(colorHex) {
  if (!colorHex) return null;
  const hit = _colorRgbCache.get(colorHex);
  if (hit !== undefined) return hit;
  let rgb = [0, 0, 0];
  try {
    const c = foundry.utils.Color.from(colorHex);
    if (c?.rgb) rgb = [c.rgb[0], c.rgb[1], c.rgb[2]];
  } catch {}
  if (_colorRgbCache.size >= 256) _colorRgbCache.delete(_colorRgbCache.keys().next().value);
  _colorRgbCache.set(colorHex, rgb);
  return rgb;
}

export class MegaLightBatch {
  totalLights = 0;
  totalVertices = 0;
  visibleIndexCount = 0;
  activeLightsCount = 0;
  useDepthTexture = false;

  lightMetaById = new Map(); // "${levelId}::${sk}_${li}" -> { id, levelId, elevation, sk, lx, ly, dimPx, vStart, vCount, weight, raw }
  sharedLightAlias = new Map(); // duplicate multi-level lightId -> canonical lightId in lightMetaById
  _sharedLightGroups = new Map(); // sharedKey -> Set<meta> (for multi-level chunked light deduplication)
  sectorBounds = [];         // [{ levelId, sk, minX, minY, maxX, maxY, idxStart, idxCount }]
  lastVisKey = "";

  geometry = null;
  weightArray = null;
  weightBuffer = null;
  weightsDirty = false;
  hideIndoorLights = false;

  // Pixel-accurate baked roof alpha mask (2048x2048) used on macro zoom (localZ < 5) so lighting logic never changes when roofs unload
  bakedRoofMask = null;
  bakedRoofOrigin = new Float32Array([0, 0]);
  bakedRoofRegion = new Float32Array([100000, 100000]);
  bakedRoofRepeat = false;
  bakedRoofElevation = Infinity;
  bakedRoofLevelId = null;
  useBakedRoofMask = false;

  resolveLightId(lightId) {
    return this.sharedLightAlias?.get?.(lightId) || lightId;
  }

  depthElevArray = null;
  depthElevBuffer = null;

  allIndices = null;
  visibleIndices = null;
  indexBuffer = null;

  illumShader = null;
  colorShader = null;
  illumMesh = null;
  colorMesh = null;
  _monoBatch = null;

  // Per-chunk streamed light batches + continental orbital macro glow layer (`boundless-chunked-v1`)
  chunkBatches = new Map(); // "${levelId}::${chunkKey}" -> { key, levelId, geometry, illumMesh, colorMesh, sectorBounds, allIndices, visibleIndices, visibleIndexCount, indexBuffer, weightArray, weightBuffer, weightsDirty, depthElevArray, depthElevBuffer, lightIds, activeCount, lastVisKey }
  macroBatch = null;        // { geometry, illumMesh, colorMesh, weightArray, weightBuffer, lastAlpha, count }
  _chunkBakeQueue = [];
  _chunkBakeGen = 0;
  _chunkBakeRaf = null;
  _lastVp = null;
  _effects = null;
  _buildPxPerFt = 20;
  _resolveWallFn = null;
  _resolveLightFn = null;
  _isSuppressedFn = null;
  _hasLevelEditsFn = null;
  _getLevelCacheSigFn = null;

  // Cross-level polygon cache: persists across same-scene level switches (cleared on scene change via clearPolyCache)
  // and hydrated/persisted across full reloads via IndexedDB (`poly-cache-db.mjs`).
  _polyCache = new Map(); // lightId -> { sig: string, offsets: Float32Array | null, hasNearbyWall: boolean }
  _polyCacheSceneId = null;
  _hydratedPolyLevels = new Set();
  _deferredBakeGen = 0;
  _deferredBakeRaf = null;
  lastPolyCacheHits = 0;
  lastPolyCacheMisses = 0;
  lastPolyCacheHydrated = 0;
  lastPolyCacheBakedHits = 0;

  clearPolyCache() {
    this._polyCache.clear();
    this._polyCacheSceneId = null;
    this._polyCacheGen = (this._polyCacheGen || 0) + 1;
    this._hydratedPolyLevels.clear();
    this._deferredBakeGen++;
    this.lastPolyCacheHits = 0;
    this.lastPolyCacheMisses = 0;
    this.lastPolyCacheHydrated = 0;
    this.lastPolyCacheBakedHits = 0;
  }

  async hydratePolyCacheFromDB(worldId, sceneId, levelIds) {
    if (!sceneId || !Array.isArray(levelIds) || !levelIds.length) return 0;
    if (this._polyCacheSceneId && this._polyCacheSceneId !== sceneId) {
      this._polyCache.clear();
      this._hydratedPolyLevels.clear();
    }
    this._polyCacheSceneId = sceneId;
    const gen = this._polyCacheGen || 0;

    const missingLevels = levelIds.filter(lid => lid && !this._hydratedPolyLevels.has(lid));
    if (!missingLevels.length) {
      this.lastPolyCacheHydrated = 0;
      return 0;
    }

    const loaded = await loadLevelPolysFromDB(worldId, sceneId, missingLevels);
    // Abort hydration if another scene mounted or clearPolyCache() ran while awaiting IndexedDB
    if (this._polyCacheSceneId !== sceneId || (this._polyCacheGen || 0) !== gen) return 0;

    for (const lid of missingLevels) this._hydratedPolyLevels.add(lid);
    let added = 0;
    for (const [lightId, entry] of loaded) {
      if (!this._polyCache.has(lightId)) {
        this._polyCache.set(lightId, entry);
        added++;
      }
    }
    this.lastPolyCacheHydrated = added;
    return added;
  }

  async persistPolyCacheToDB(worldId, sceneId, levelIds = null) {
    if (!sceneId || this._polyCacheSceneId !== sceneId || !this._polyCache.size) return false;
    const filterSet = Array.isArray(levelIds) && levelIds.length ? new Set(levelIds) : null;
    const byLevel = new Map();
    for (const [lightId, entry] of this._polyCache) {
      const sep = lightId.indexOf("::");
      if (sep <= 0) continue;
      const lid = lightId.slice(0, sep);
      if (filterSet && !filterSet.has(lid)) continue;
      let list = byLevel.get(lid);
      if (!list) {
        list = [];
        byLevel.set(lid, list);
      }
      list.push([lightId, entry.sig, entry.offsets, Boolean(entry.hasNearbyWall)]);
    }
    if (!byLevel.size) return false;
    return saveLevelPolysToDB(worldId, sceneId, byLevel);
  }

  async clearPolyCacheDB(sceneId = null, worldId = null) {
    if (!sceneId || sceneId === this._polyCacheSceneId) {
      this.clearPolyCache();
    }
    return clearPolyCacheStorage(sceneId, worldId);
  }

  _buildNativeEdgesSig(nativeEdges) {
    if (!nativeEdges?.length) return "0";
    let h = 2166136261 >>> 0;
    for (let i = 0; i < nativeEdges.length; i++) {
      const e = nativeEdges[i];
      h = Math.imul(h ^ Math.round(e.a.x), 16777619) >>> 0;
      h = Math.imul(h ^ Math.round(e.a.y), 16777619) >>> 0;
      h = Math.imul(h ^ Math.round(e.b.x), 16777619) >>> 0;
      h = Math.imul(h ^ Math.round(e.b.y), 16777619) >>> 0;
      h = Math.imul(h ^ (e.light || 0), 16777619) >>> 0;
      h = Math.imul(h ^ (e.direction || 0), 16777619) >>> 0;
      h = Math.imul(h ^ (e.threshold?.light ? Math.round(e.threshold.light * 10) : 0), 16777619) >>> 0;
      h = Math.imul(h ^ (e.threshold?.attenuation ? 1 : 0), 16777619) >>> 0;
    }
    return `${nativeEdges.length}:${h.toString(36)}`;
  }
  _onBatchChanged = null;
  _depthElevCheckMap = new Map(); // elevation -> last mapped depthElevation [0..1]
  _currentDarkness = 0;
  _hasDarknessRangedLights = false;

  _createMeshBatch({ key, levelId, vertCursor, centersArr, offsetsArr, paramsArr, colorsArr, stylesArr, indicesArr, sectorBounds, weights, depthElevs }) {
    this._ensureShaders();
    const IdxArr = vertCursor > 65535 ? Uint32Array : Uint16Array;
    const allIndices = new IdxArr(indicesArr);
    const visibleIndices = new IdxArr(indicesArr);
    const weightBuffer = new PIXI.Buffer(weights, false, false);
    const depthElevBuffer = new PIXI.Buffer(depthElevs, false, false);
    const indexBuffer = new PIXI.Buffer(visibleIndices, false, true);

    const geometry = new PIXI.Geometry()
      .addAttribute("aCenter", new Float32Array(centersArr), 2)
      .addAttribute("aOffset", new Float32Array(offsetsArr), 2)
      .addAttribute("aParams", new Float32Array(paramsArr), 4)
      .addAttribute("aColor", new Float32Array(colorsArr), 3)
      .addAttribute("aStyle", new Float32Array(stylesArr), 4)
      .addAttribute("aWeight", weightBuffer, 1)
      .addAttribute("aDepthElev", depthElevBuffer, 1)
      .addIndex(indexBuffer);

    const illumMesh = new PIXI.Mesh(geometry, this.illumShader);
    illumMesh.blendMode = PIXI.BLEND_MODES.MAX_COLOR;
    illumMesh.zIndex = -10;
    illumMesh.eventMode = "none";
    illumMesh.cullable = false;
    illumMesh.size = allIndices.length;

    const colorMesh = new PIXI.Mesh(geometry, this.colorShader);
    colorMesh.blendMode = PIXI.BLEND_MODES.SCREEN;
    colorMesh.zIndex = -10;
    colorMesh.eventMode = "none";
    colorMesh.cullable = false;
    colorMesh.size = allIndices.length;

    return {
      key,
      levelId,
      geometry,
      illumMesh,
      colorMesh,
      sectorBounds,
      allIndices,
      visibleIndices,
      visibleIndexCount: allIndices.length,
      indexBuffer,
      weightArray: weights,
      weightBuffer,
      weightsDirty: false,
      depthElevArray: depthElevs,
      depthElevBuffer,
      lightIds: [],
      activeCount: 0,
      lastVisKey: ""
    };
  }

  _destroyMeshBatch(batch) {
    if (!batch) return;
    batch.illumMesh?.parent?.removeChild(batch.illumMesh);
    batch.illumMesh?.destroy({ children: false });
    batch.colorMesh?.parent?.removeChild(batch.colorMesh);
    batch.colorMesh?.destroy({ children: false });
    this._destroyGeometry(batch.geometry);
  }

  _ensureShaders() {
    if (this.illumShader && this.colorShader) return;
    const screenDims = new Float32Array([
      canvas.screenDimensions?.[0] || 1,
      canvas.screenDimensions?.[1] || 1
    ]);
    this.illumShader = PIXI.Shader.from(LIGHT_BATCH_VERT, LIGHT_ILLUM_FRAG, {
      uScreenDimensions: screenDims,
      uTime: 0,
      uStageScale: 1,
      uMinScreenRadius: 0.0,
      uDarknessLevelTexture: PIXI.Texture.WHITE,
      uHasDarknessTexture: false,
      uDepthTexture: PIXI.Texture.WHITE,
      uUseDepthTexture: false,
      uBakedRoofMask: PIXI.Texture.EMPTY,
      uUseBakedRoofMask: false,
      uBakedRoofOrigin: this.bakedRoofOrigin,
      uBakedRoofRegion: this.bakedRoofRegion,
      uBakedRoofRepeat: false,
      uStaticBg: new Float32Array([0.89, 0.89, 0.89]),
      uStaticBright: new Float32Array([1, 1, 1]),
      uStaticDim: new Float32Array([0.92, 0.92, 0.92]),
      uAmbientDaylight: new Float32Array([0.933, 0.933, 0.933]),
      uAmbientDarkness: new Float32Array([0.188, 0.188, 0.188]),
      uAmbientBrightest: new Float32Array([1, 1, 1]),
      uWeights: new Float32Array([0, 0.5, 0.25, 1]),
      uAttenuation: FOUNDRY_DEFAULT_ATTENUATION,
      uSsSoftEdge: 0.0,
      uSsPhotoStrength: 0.0
    });
    this.illumShader.update = () => this._updateIllumUniforms();

    this.colorShader = PIXI.Shader.from(LIGHT_BATCH_VERT, LIGHT_COLOR_FRAG, {
      uScreenDimensions: screenDims,
      uTime: 0,
      uStageScale: 1,
      uMinScreenRadius: 0.0,
      uPrimaryTexture: PIXI.Texture.WHITE,
      uHasPrimaryTexture: false,
      uDepthTexture: PIXI.Texture.WHITE,
      uUseDepthTexture: false,
      uBakedRoofMask: PIXI.Texture.EMPTY,
      uUseBakedRoofMask: false,
      uBakedRoofOrigin: this.bakedRoofOrigin,
      uBakedRoofRegion: this.bakedRoofRegion,
      uBakedRoofRepeat: false,
      uAttenuation: FOUNDRY_DEFAULT_ATTENUATION,
      uMacroLift: 0,
      uSsSoftEdge: 0.0,
      uSsPhotoStrength: 0.0
    });
    this.colorShader.update = () => this._updateColorUniforms();
  }

  _buildMacroBatch(macroLightsList) {
    if (!Array.isArray(macroLightsList) || macroLightsList.length === 0) return;
    this._ensureShaders();
    const centers = [];
    const offsets = [];
    const params = [];
    const colors = [];
    const styles = [];
    const indices = [];
    let vc = 0;

    for (let i = 0; i < macroLightsList.length; i++) {
      const m = macroLightsList[i];
      if (!m || m.length < 3) continue;
      const lx = m[0], ly = m[1], rad = m[2] * 0.68;
      const colorHex = m[3] || "#ffaa44";
      const alpha = Math.min(0.45, (m[4] ?? 0.45) * 0.55);
      let r = 1, g = 0.72, b = 0.35;
      if (colorHex) {
        const rgb = resolveColorRgb(colorHex);
        r = rgb[0]; g = rgb[1]; b = rgb[2];
      }
      const v0 = vc++;
      const v1 = vc++;
      const v2 = vc++;
      const v3 = vc++;
      const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
      for (const [ox, oy] of corners) {
        centers.push(lx, ly);
        offsets.push(ox, oy);
        params.push(rad, 0.0, alpha, -2.0);
        colors.push(r, g, b);
        styles.push(FOUNDRY_DEFAULT_ATTENUATION, 0.5, 3, 3);
      }
      indices.push(v0, v1, v2, v0, v2, v3);
    }
    if (vc === 0) return;

    const weights = new Float32Array(vc);
    weights.fill(1.0);
    const weightBuffer = new PIXI.Buffer(weights, false, false);
    const depthElevs = new Float32Array(vc);
    depthElevs.fill(1.0);
    const IdxArr = vc > 65535 ? Uint32Array : Uint16Array;

    const geometry = new PIXI.Geometry()
      .addAttribute("aCenter", new Float32Array(centers), 2)
      .addAttribute("aOffset", new Float32Array(offsets), 2)
      .addAttribute("aParams", new Float32Array(params), 4)
      .addAttribute("aColor", new Float32Array(colors), 3)
      .addAttribute("aStyle", new Float32Array(styles), 4)
      .addAttribute("aWeight", weightBuffer, 1)
      .addAttribute("aDepthElev", new PIXI.Buffer(depthElevs, false, false), 1)
      .addIndex(new IdxArr(indices));

    const illumMesh = new PIXI.Mesh(geometry, this.illumShader);
    illumMesh.blendMode = PIXI.BLEND_MODES.MAX_COLOR;
    illumMesh.zIndex = -11;
    illumMesh.eventMode = "none";
    illumMesh.cullable = false;
    illumMesh.visible = false;

    const colorMesh = new PIXI.Mesh(geometry, this.colorShader);
    colorMesh.blendMode = PIXI.BLEND_MODES.SCREEN;
    colorMesh.zIndex = -11;
    colorMesh.eventMode = "none";
    colorMesh.cullable = false;
    colorMesh.visible = false;

    this.macroBatch = {
      geometry, illumMesh, colorMesh,
      weightArray: weights, weightBuffer, lastAlpha: 1.0,
      count: macroLightsList.length
    };
  }

  _collectNativeWallEdges(levelId, EdgeCls, pxPerFt = this._buildPxPerFt || 20) {
    const nativeEdges = [];
    if (canvas.scene?.walls) {
      for (const w of canvas.scene.walls) {
        if (w.light === 0) continue;
        if (w.door && w.ds === 1) continue;
        if (w.levels?.size && !w.levels.has(levelId)) continue;
        const [x1, y1, x2, y2] = w.c;
        const threshold = buildEdgeThresholdPx(w.threshold, pxPerFt);
        nativeEdges.push(new EdgeCls({ x: x1, y: y1 }, { x: x2, y: y2 }, {
          id: `nw_${levelId}_${w.id}`, type: "wall",
          move: w.move, sight: w.sight, light: w.light, darkness: w.darkness ?? w.light, sound: w.sound, direction: w.dir || 0,
          ...(threshold ? { threshold } : {})
        }));
      }
    }
    return nativeEdges;
  }

  _computeEffectiveWeight(meta) {
    if (meta.sharedSuppressed) return 0.0;
    if (this.hideIndoorLights && meta.isIndoor) return 0.0;
    if (this.useBakedRoofMask && this.bakedRoofLevelId && meta.isIndoor && meta.levelId && meta.levelId !== this.bakedRoofLevelId) {
      return 0.0;
    }
    const d = this._currentDarkness;
    if (d < meta.darkMin || d > meta.darkMax) return 0.0;
    return meta.baseWeight;
  }

  _reconcileSharedGroup(sharedKey, dirtyBatches = null) {
    const grp = this._sharedLightGroups.get(sharedKey);
    if (!grp || grp.size === 0) {
      this._sharedLightGroups.delete(sharedKey);
      return;
    }
    const viewLid = globalThis.canvas?.level?.id || null;
    let canon = null;
    for (const m of grp) {
      if (!canon) { canon = m; continue; }
      if (viewLid && m.levelId === viewLid && canon.levelId !== viewLid) canon = m;
    }
    for (const m of grp) {
      const wantSup = m !== canon;
      if (wantSup) this.sharedLightAlias.set(m.id, canon.id);
      else this.sharedLightAlias.delete(m.id);
      if (Boolean(m.sharedSuppressed) !== wantSup) {
        m.sharedSuppressed = wantSup;
        if (!wantSup) {
          m.baseWeight = this._isSuppressedFn?.(m.id) ? 0.0 : 1.0;
        }
        this._applyMetaEffectiveWeight(m);
        if (dirtyBatches && m.batch) dirtyBatches.add(m.batch);
      }
    }
  }

  /**
   * Build a single unified GPU mesh covering all lights across all currently visible Boundless levels.
   * Each light's wall visibility polygon is computed strictly against its own Level's walls (+ native WallDocuments on that Level).
   * @param {Array<{level: Level, spec: object}>} visibleLevelLayers
   * @param {number} pxPerFt
   */
  build(visibleLevelLayers, pxPerFt, resolveWallFn = null, resolveLightFn = null, opts = {}) {
    const prevHideIndoor = this.hideIndoorLights;
    this.destroy();
    this.hideIndoorLights = prevHideIndoor;
    if (!visibleLevelLayers?.length || !canvas?.level) return;

    this._buildPxPerFt = pxPerFt;
    this._resolveWallFn = resolveWallFn;
    this._resolveLightFn = resolveLightFn;
    this._isSuppressedFn = opts.isSuppressedFn || null;
    this._hasLevelEditsFn = opts.hasLevelEditsFn || null;
    this._getLevelCacheSigFn = opts.getLevelCacheSigFn || null;
    this._onBatchChanged = opts.onBatchChanged || null;
    this._onChunkBaked = opts.onChunkBaked || null;
    this._currentDarkness = canvas.environment?.darknessLevel ?? 0;

    const curSceneId = canvas.scene?.id || null;
    if (this._polyCacheSceneId && curSceneId && this._polyCacheSceneId !== curSceneId) {
      this._polyCache.clear();
      this._hydratedPolyLevels.clear();
    }
    this._polyCacheSceneId = curSceneId;
    this.lastPolyCacheHits = 0;
    this.lastPolyCacheMisses = 0;
    this.lastPolyCacheBakedHits = 0;
    const deferredJobs = [];
    const timeSliceThreshold = Number.isFinite(opts.timeSliceThreshold) ? opts.timeSliceThreshold : 0;
    const syncBudgetMs = Number.isFinite(opts.syncBudgetMs) ? opts.syncBudgetMs : 14;
    const syncBakeStartMs = performance.now();
    let syncComputedCount = 0;

    const EdgeCls = foundry.canvas.geometry.edges.Edge;
    const CSP = foundry.canvas.geometry.ClockwiseSweepPolygon;

    const bufs = {
      centersArr: [],
      offsetsArr: [],
      paramsArr: [],
      colorsArr: [],
      stylesArr: [],
      indicesArr: [],
      vertCursor: 0
    };
    const combinedMacroLights = [];
    let lightCount = 0;

    const seenSharedLightKeys = visibleLevelLayers.length > 1 ? new Map() : null;
    const orderedLevelLayers = visibleLevelLayers.length > 1
      ? visibleLevelLayers.slice().sort((a, b) => (b?.level?.isView ? 1 : 0) - (a?.level?.isView ? 1 : 0))
      : visibleLevelLayers;

    for (const layerEntry of orderedLevelLayers) {
      const { level, spec } = layerEntry;
      if (!spec || !level) continue;
      if (spec.chunks?.baseUrl) {
        if (Array.isArray(spec.macroLights) && spec.macroLights.length) {
          for (let i = 0; i < spec.macroLights.length; i++) combinedMacroLights.push(spec.macroLights[i]);
        }
        continue;
      }
      const sectors = spec.sectors;
      if (!sectors) continue;

      const levelId = level.id;
      const defaultLightElev = getLevelBaseElevation(level) + 6;
      const nativeEdges = this._collectNativeWallEdges(levelId, EdgeCls);
      const rawExtraSig = this._getLevelCacheSigFn ? String(this._getLevelCacheSigFn(levelId) ?? "") : "";
      const extraLevelSig = rawExtraSig.replace(/\|od:[^|]*/g, "");
      const hasSigWallEdits = Boolean(extraLevelSig && /(?:^|\|)we:(?!0(?:\||$))/.test(extraLevelSig));
      const hasEditsOnLevel = Boolean(this._hasLevelEditsFn?.(levelId)) || hasSigWallEdits || nativeEdges.length > 0;
      let wallGeomHash;
      if (spec._wallGeomHashRef === sectors && typeof spec._wallGeomHash === "string") {
        wallGeomHash = spec._wallGeomHash;
      } else {
        wallGeomHash = hashLevelWallGeometry(sectors);
        spec._wallGeomHash = wallGeomHash;
        spec._wallGeomHashRef = sectors;
      }
      const levelCacheSig = `${levelId}|e:${hasEditsOnLevel ? 1 : 0}|${extraLevelSig}|nw:${this._buildNativeEdgesSig(nativeEdges)}|wg:${wallGeomHash}`;

      const bp = spec.bakedPolys;
      const canUseSpecBakedPolys = Boolean(
        bp && typeof bp === "object" && bp.polys && typeof bp.polys === "object" &&
        bp.wg === wallGeomHash &&
        (!bp.pxPerFt || Math.abs(bp.pxPerFt - pxPerFt) < 0.01) &&
        !hasEditsOnLevel
      );

      let sectorEdges = null;
      let localEdgeStore = null;
      let fakeLevel = null;
      const simSectorPx = layerEntry.simSectorPx || spec.simSectorPx || ((spec.worldPx && spec.simGrid) ? (spec.worldPx / spec.simGrid) : 0);
      const ensureLevelEdgeContext = () => {
        if (sectorEdges) return;
        sectorEdges = buildSectorEdgeMap(sectors, levelId, pxPerFt, EdgeCls, resolveWallFn, simSectorPx);
        const built = createLocalFakeLevel(level, spec.worldPx || 100000, levelId, EdgeCls);
        localEdgeStore = built.localEdgeStore;
        fakeLevel = built.fakeLevel;
      };

      const topElev = getLevelRoofElevation(level);

      for (const [sk, sec] of Object.entries(sectors)) {
        if (!sec?.l?.length) continue;
        const [sx, sy] = sk.split("_").map(Number);
        let localEdges = null;
        const ensureLocalEdges = () => {
          if (localEdges) {
            localEdgeStore._list = localEdges;
            return localEdges;
          }
          ensureLevelEdgeContext();
          localEdges = collectEdgesInRadius(sectorEdges, nativeEdges, 0, 0, 0, 0, sx, sy);
          localEdgeStore._list = localEdges;
          return localEdges;
        };
        const getEdgesForLight = (lxVal, lyVal, dimVal) => {
          if (simSectorPx > 0 && (dimVal > simSectorPx || Math.floor(lxVal / simSectorPx) !== sx || Math.floor(lyVal / simSectorPx) !== sy)) {
            ensureLevelEdgeContext();
            const customEdges = collectEdgesInRadius(sectorEdges, nativeEdges, lxVal, lyVal, dimVal, simSectorPx, sx, sy);
            localEdgeStore._list = customEdges;
            return customEdges;
          }
          return ensureLocalEdges();
        };

        const idxStart = bufs.indicesArr.length;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

        for (let li = 0; li < sec.l.length; li++) {
          const raw = sec.l[li];
          const extra = raw[8] && typeof raw[8] === "object" ? raw[8] : null;
          const resolved = resolveLightFn
            ? resolveLightFn(levelId, sk, li, raw, level)
            : {
                x: raw[0], y: raw[1], dim: raw[2], bright: raw[3],
                color: raw[4], alpha: raw[5] ?? 0.5, anim: raw[6] || "",
                elevation: Number.isFinite(raw[7]) ? raw[7] : defaultLightElev,
                hidden: Boolean(extra?.hidden),
                walls: extra?.walls !== false,
                angle: extra?.angle ?? 360,
                rotation: extra?.rotation ?? 0,
                darkMin: extra?.darkMin ?? 0,
                darkMax: extra?.darkMax ?? 1,
                ...extractLightStyle(extra)
              };
          if (!resolved || resolved.hidden) continue;
          const lx = resolved.x, ly = resolved.y;
          const dimFt = resolved.dim, brightFt = resolved.bright;
          const colorHex = resolved.color, alpha = resolved.alpha, anim = resolved.anim;
          const dimPx = Math.max(dimFt || 0, brightFt || 0) * pxPerFt;
          const angle = resolved.angle ?? 360;
          const rotation = resolved.rotation ?? 0;
          const useWalls = resolved.walls !== false;
          const darkMin = resolved.darkMin ?? 0;
          const darkMax = resolved.darkMax ?? 1;
          const style = extractLightStyle(resolved);
          const shaderAtt = computeShaderAttenuation(style.attenuation);
          if (dimPx <= 0 || angle <= 0) continue;

          const elevation = Number.isFinite(resolved.elevation) ? resolved.elevation : defaultLightElev;
          const lightId = `${levelId}::${sk}_${li}`;
          const resolvedGid = resolved.gid ?? extra?.gid;
          if (seenSharedLightKeys) {
            const lk = resolvedGid
              ? `g:${resolvedGid}`
              : `f:${lx}|${ly}|${dimFt}|${brightFt}|${elevation}|${colorHex || ""}|${alpha ?? 0.5}|${angle}|${rotation}|${anim || ""}`;
            const canonId = seenSharedLightKeys.get(lk);
            if (canonId) {
              this.sharedLightAlias.set(lightId, canonId);
              continue;
            }
            seenSharedLightKeys.set(lk, lightId);
          }
          const effectiveRaw = [lx, ly, dimFt, brightFt, colorHex, alpha, anim, elevation];
          if (extra) effectiveRaw.push(extra);
          const ratio = Math.min(1, ((brightFt || 0) * pxPerFt) / dimPx);
          const aVal = alpha ?? 0.5;
          let r = 0, g = 0, b = 0;
          if (colorHex) {
            const rgb = resolveColorRgb(colorHex);
            r = rgb[0]; g = rgb[1]; b = rgb[2];
          }
          const basePhase = Math.abs(Math.sin(lx * 0.0137 + ly * 0.0193 + elevation * 0.31) * 100.0);
          const vStart = bufs.vertCursor;
          const polySig = `${lx},${ly},${dimPx},${angle},${rotation},${useWalls ? 1 : 0}|${levelCacheSig}`;
          const cachedPoly = this._polyCache.get(lightId);

          let hasNearbyWall = false;
          let offsets = null;
          if (cachedPoly && cachedPoly.sig === polySig) {
            hasNearbyWall = cachedPoly.hasNearbyWall;
            offsets = cachedPoly.offsets;
            this.lastPolyCacheHits++;
          } else if (canUseSpecBakedPolys) {
            const pre = bp.polys[`${sk}_${li}`];
            if (Array.isArray(pre) && pre.length >= 6) {
              offsets = Float32Array.from(pre);
              const animNorm = String(anim || "").trim().toLowerCase();
              if (useWalls && angle < 360 && ROTATE_ANIM_TYPES.has(animNorm)) {
                const edges = getEdgesForLight(lx, ly, dimPx);
                for (let ei = 0; ei < edges.length; ei++) {
                  const e = edges[ei];
                  if (Math.max(e.a.x, e.b.x) >= lx - dimPx && Math.min(e.a.x, e.b.x) <= lx + dimPx &&
                      Math.max(e.a.y, e.b.y) >= ly - dimPx && Math.min(e.a.y, e.b.y) <= ly + dimPx) {
                    hasNearbyWall = true;
                    break;
                  }
                }
              } else {
                hasNearbyWall = useWalls;
              }
            }
            this._polyCache.set(lightId, { sig: polySig, offsets, hasNearbyWall });
            this.lastPolyCacheHits++;
            this.lastPolyCacheBakedHits++;
          } else if (timeSliceThreshold > 0 && syncComputedCount >= timeSliceThreshold && (performance.now() - syncBakeStartMs) >= syncBudgetMs) {
            this.lastPolyCacheMisses++;
            deferredJobs.push({
              lightId, polySig, lx, ly, dimPx, angle, rotation, useWalls,
              ensureLocalEdges: () => getEdgesForLight(lx, ly, dimPx),
              getFakeLevel: () => { ensureLevelEdgeContext(); return fakeLevel; }
            });
          } else {
            this.lastPolyCacheMisses++;
            syncComputedCount++;
            const edges = getEdgesForLight(lx, ly, dimPx);
            const computed = computeSingleLightPoly(lx, ly, dimPx, angle, rotation, useWalls, edges, fakeLevel, CSP);
            offsets = computed.offsets;
            hasNearbyWall = computed.hasNearbyWall;
            this._polyCache.set(lightId, { sig: polySig, offsets, hasNearbyWall });
          }

          const canRotateCone = angle < 360 && !(useWalls && hasNearbyWall);
          const phase = encodeLightAnimPhase(anim, basePhase, canRotateCone);
          const effAlpha = aVal * getAnimColorationGain(anim);
          appendLightGeometry(bufs, lx, ly, dimPx, ratio, effAlpha, phase, r, g, b, shaderAtt, style, offsets);

          const vCount = bufs.vertCursor - vStart;
          const isIndoor = isLightIndoor(lx, ly, elevation, topElev, spec.overlays, sectors, null, simSectorPx, sx, sy, spec.tiles);
          if (darkMin > 0 || darkMax < 1) this._hasDarknessRangedLights = true;
          const suppressed = Boolean(this._isSuppressedFn?.(lightId));
          this.lightMetaById.set(lightId, {
            id: lightId, levelId, elevation, sk, lx, ly, dimPx, vStart, vCount,
            weight: 1.0, baseWeight: suppressed ? 0.0 : 1.0, isIndoor,
            walls: useWalls, angle, rotation, darkMin, darkMax,
            speed: style.speed, intensity: style.intensity, reverse: Boolean(resolved.reverse ?? extra?.reverse),
            coloration: style.coloration, attenuation: style.attenuation, luminosity: style.luminosity,
            shadows: Number.isFinite(Number(resolved.shadows ?? extra?.shadows)) ? Number(resolved.shadows ?? extra?.shadows) : 0,
            contrast: Number.isFinite(Number(resolved.contrast ?? extra?.contrast)) ? Number(resolved.contrast ?? extra?.contrast) : 0,
            saturation: Number.isFinite(Number(resolved.saturation ?? extra?.saturation)) ? Number(resolved.saturation ?? extra?.saturation) : 0,
            raw: effectiveRaw
          });

          if (lx - dimPx < minX) minX = lx - dimPx;
          if (ly - dimPx < minY) minY = ly - dimPx;
          if (lx + dimPx > maxX) maxX = lx + dimPx;
          if (ly + dimPx > maxY) maxY = ly + dimPx;
          lightCount++;
        }

        const idxCount = bufs.indicesArr.length - idxStart;
        if (idxCount > 0) {
          this.sectorBounds.push({ levelId, sk, minX, minY, maxX, maxY, idxStart, idxCount });
        }
      }
    }

    if (combinedMacroLights.length > 0) {
      this._buildMacroBatch(combinedMacroLights);
    }

    this.totalLights = lightCount;
    this.activeLightsCount = lightCount;
    this.totalVertices = bufs.vertCursor;
    if (this.totalLights === 0 || bufs.vertCursor === 0) return;

    const weights = new Float32Array(bufs.vertCursor);
    weights.fill(1.0);
    const depthElevs = new Float32Array(bufs.vertCursor);
    depthElevs.fill(1.0);

    const monoBatch = this._createMeshBatch({
      key: "__monolith__",
      levelId: null,
      vertCursor: bufs.vertCursor,
      centersArr: bufs.centersArr,
      offsetsArr: bufs.offsetsArr,
      paramsArr: bufs.paramsArr,
      colorsArr: bufs.colorsArr,
      stylesArr: bufs.stylesArr,
      indicesArr: bufs.indicesArr,
      sectorBounds: this.sectorBounds,
      weights,
      depthElevs
    });

    let initialActive = 0;
    for (const meta of this.lightMetaById.values()) {
      meta.batch = monoBatch;
      monoBatch.lightIds.push(meta.id);
      const eff = this._computeEffectiveWeight(meta);
      meta.weight = eff;
      if (eff !== 1.0) weights.fill(eff, meta.vStart, meta.vStart + meta.vCount);
      if (eff > 0.001) initialActive++;
    }
    monoBatch.activeCount = initialActive;
    this.activeLightsCount = initialActive;

    const hasVis = monoBatch.visibleIndexCount > 0 && monoBatch.activeCount > 0;
    monoBatch.illumMesh.visible = hasVis;
    monoBatch.colorMesh.visible = hasVis;

    // Bind public aliases to the unified monolithic batch for full backwards compatibility
    this._monoBatch = monoBatch;
    this.geometry = monoBatch.geometry;
    this.illumMesh = monoBatch.illumMesh;
    this.colorMesh = monoBatch.colorMesh;
    this.weightArray = monoBatch.weightArray;
    this.weightBuffer = monoBatch.weightBuffer;
    this.depthElevArray = monoBatch.depthElevArray;
    this.depthElevBuffer = monoBatch.depthElevBuffer;
    this.allIndices = monoBatch.allIndices;
    this.visibleIndices = monoBatch.visibleIndices;
    this.visibleIndexCount = monoBatch.visibleIndexCount;
    this.indexBuffer = monoBatch.indexBuffer;

    this.syncDepthElevations(false);

    if (deferredJobs.length > 0) {
      this._startDeferredPolyBake(
        deferredJobs,
        CSP,
        opts.onDeferredPolysReady || null,
        Number(opts.deferredBudgetMs) || 8
      );
    }
  }

  _startDeferredPolyBake(jobs, CSP, onReady, budgetMs = 8) {
    const gen = ++this._deferredBakeGen;
    let cursor = 0;
    const schedule = (fn) => {
      if (typeof globalThis.requestAnimationFrame === "function") {
        this._deferredBakeIsTimer = false;
        this._deferredBakeRaf = globalThis.requestAnimationFrame(fn);
      } else {
        this._deferredBakeIsTimer = true;
        this._deferredBakeRaf = setTimeout(fn, 0);
      }
    };

    const step = () => {
      this._deferredBakeRaf = null;
      if (this._deferredBakeGen !== gen) return;
      const t0 = performance.now();
      while (cursor < jobs.length) {
        const job = jobs[cursor++];
        const edges = job.ensureLocalEdges();
        const fakeLevel = job.getFakeLevel();
        const { offsets, hasNearbyWall } = computeSingleLightPoly(
          job.lx, job.ly, job.dimPx, job.angle, job.rotation, job.useWalls,
          edges, fakeLevel, CSP
        );
        this._polyCache.set(job.lightId, { sig: job.polySig, offsets, hasNearbyWall });
        if ((performance.now() - t0) >= budgetMs) break;
      }
      if (cursor < jobs.length) {
        schedule(step);
      } else if (this._deferredBakeGen === gen) {
        onReady?.();
      }
    };
    schedule(step);
  }

  /**
   * Background time-sliced light polygon prewarmer for adjacent (currently unviewed) levels.
   * Runs inside small idle slices (`<= budgetMs`) so 120 FPS never drops, populates `_polyCache`,
   * and persists finished level polygons into IndexedDB.
   */
  async prewarmLevelPolysTimeSliced(layerEntry, pxPerFt, resolveWallFn = null, resolveLightFn = null, {
    worldId = "world",
    sceneId = null,
    budgetMs = 5,
    shouldAbort = null,
    hasLevelEditsFn = null,
    getLevelCacheSigFn = null
  } = {}) {
    const { level, spec } = layerEntry || {};
    if (!level || !spec?.sectors || spec.chunks?.baseUrl) {
      return { computed: 0, skipped: 0, aborted: false };
    }
    const EdgeCls = globalThis.foundry?.canvas?.geometry?.edges?.Edge;
    const CSP = globalThis.foundry?.canvas?.geometry?.ClockwiseSweepPolygon;
    if (!EdgeCls || !CSP) return { computed: 0, skipped: 0, aborted: false };

    const curSceneId = sceneId || canvas?.scene?.id || null;
    if (this._polyCacheSceneId && curSceneId && this._polyCacheSceneId !== curSceneId) {
      return { computed: 0, skipped: 0, aborted: true };
    }
    if (curSceneId) this._polyCacheSceneId = curSceneId;
    const cacheGen = this._polyCacheGen || 0;

    const levelId = level.id;
    const sectors = spec.sectors;
    const defaultLightElev = getLevelBaseElevation(level) + 6;
    const prevPxPerFt = this._buildPxPerFt;
    this._buildPxPerFt = pxPerFt;
    const nativeEdges = this._collectNativeWallEdges(levelId, EdgeCls);
    this._buildPxPerFt = prevPxPerFt;
    const rawExtraSig = getLevelCacheSigFn ? String(getLevelCacheSigFn(levelId) ?? "") : "";
    const extraLevelSig = rawExtraSig.replace(/\|od:[^|]*/g, "");
    const hasSigWallEdits = Boolean(extraLevelSig && /(?:^|\|)we:(?!0(?:\||$))/.test(extraLevelSig));
    const hasEditsOnLevel = Boolean(hasLevelEditsFn?.(levelId)) || hasSigWallEdits || nativeEdges.length > 0;
    const wallGeomHash = hashLevelWallGeometry(sectors);
    const levelCacheSig = `${levelId}|e:${hasEditsOnLevel ? 1 : 0}|${extraLevelSig}|nw:${this._buildNativeEdgesSig(nativeEdges)}|wg:${wallGeomHash}`;

    const bp = spec.bakedPolys;
    const canUseSpecBakedPolys = Boolean(
      bp && typeof bp === "object" && bp.polys && typeof bp.polys === "object" &&
      bp.wg === wallGeomHash &&
      (!bp.pxPerFt || Math.abs(bp.pxPerFt - pxPerFt) < 0.01) &&
      !hasEditsOnLevel
    );

    const simSectorPx = layerEntry.simSectorPx || spec.simSectorPx || ((spec.worldPx && spec.simGrid) ? (spec.worldPx / spec.simGrid) : 0);
    let sectorEdges = null;
    let localEdgeStore = null;
    let fakeLevel = null;
    const ensureEdgeCtx = () => {
      if (sectorEdges) return;
      sectorEdges = buildSectorEdgeMap(sectors, levelId, pxPerFt, EdgeCls, resolveWallFn, simSectorPx);
      const built = createLocalFakeLevel(level, spec.worldPx || 100000, levelId, EdgeCls);
      localEdgeStore = built.localEdgeStore;
      fakeLevel = built.fakeLevel;
    };

    let computed = 0;
    let skipped = 0;
    let sliceStart = performance.now();

    for (const [sk, sec] of Object.entries(sectors)) {
      if (shouldAbort?.() || (this._polyCacheGen || 0) !== cacheGen || (curSceneId && this._polyCacheSceneId !== curSceneId)) {
        return { computed, skipped, aborted: true };
      }
      if (!sec?.l?.length) continue;
      const [sx, sy] = sk.split("_").map(Number);
      let localEdges = null;
      const ensureLocalEdges = () => {
        if (localEdges) {
          localEdgeStore._list = localEdges;
          return localEdges;
        }
        ensureEdgeCtx();
        localEdges = collectEdgesInRadius(sectorEdges, nativeEdges, 0, 0, 0, 0, sx, sy);
        localEdgeStore._list = localEdges;
        return localEdges;
      };
      const getEdgesForLight = (lxVal, lyVal, dimVal) => {
        if (simSectorPx > 0 && (dimVal > simSectorPx || Math.floor(lxVal / simSectorPx) !== sx || Math.floor(lyVal / simSectorPx) !== sy)) {
          ensureEdgeCtx();
          const customEdges = collectEdgesInRadius(sectorEdges, nativeEdges, lxVal, lyVal, dimVal, simSectorPx, sx, sy);
          localEdgeStore._list = customEdges;
          return customEdges;
        }
        return ensureLocalEdges();
      };

      for (let li = 0; li < sec.l.length; li++) {
        if (shouldAbort?.() || (this._polyCacheGen || 0) !== cacheGen || (curSceneId && this._polyCacheSceneId !== curSceneId)) {
          return { computed, skipped, aborted: true };
        }
        const raw = sec.l[li];
        const extra = raw[8] && typeof raw[8] === "object" ? raw[8] : null;
        const resolved = resolveLightFn
          ? resolveLightFn(levelId, sk, li, raw, level)
          : {
              x: raw[0], y: raw[1], dim: raw[2], bright: raw[3],
              anim: raw[6] || "",
              hidden: Boolean(extra?.hidden),
              walls: extra?.walls !== false,
              angle: extra?.angle ?? 360,
              rotation: extra?.rotation ?? 0,
              elevation: Number.isFinite(raw[7]) ? raw[7] : defaultLightElev
            };
        if (!resolved || resolved.hidden) continue;
        const lx = resolved.x, ly = resolved.y;
        const dimPx = Math.max(resolved.dim || 0, resolved.bright || 0) * pxPerFt;
        const angle = resolved.angle ?? 360;
        const rotation = resolved.rotation ?? 0;
        const useWalls = resolved.walls !== false;
        if (dimPx <= 0 || angle <= 0) continue;

        const lightId = `${levelId}::${sk}_${li}`;
        const polySig = `${lx},${ly},${dimPx},${angle},${rotation},${useWalls ? 1 : 0}|${levelCacheSig}`;
        const existing = this._polyCache.get(lightId);
        if (existing && existing.sig === polySig) {
          skipped++;
          continue;
        }
        if (canUseSpecBakedPolys) {
          const pre = bp.polys[`${sk}_${li}`];
          const offsets = (Array.isArray(pre) && pre.length >= 6) ? Float32Array.from(pre) : null;
          let hasNearbyWall = false;
          if (offsets) {
            const animNorm = String(resolved.anim || "").trim().toLowerCase();
            if (useWalls && angle < 360 && ROTATE_ANIM_TYPES.has(animNorm)) {
              const edges = getEdgesForLight(lx, ly, dimPx);
              for (let ei = 0; ei < edges.length; ei++) {
                const e = edges[ei];
                if (Math.max(e.a.x, e.b.x) >= lx - dimPx && Math.min(e.a.x, e.b.x) <= lx + dimPx &&
                    Math.max(e.a.y, e.b.y) >= ly - dimPx && Math.min(e.a.y, e.b.y) <= ly + dimPx) {
                  hasNearbyWall = true;
                  break;
                }
              }
            } else {
              hasNearbyWall = useWalls;
            }
          }
          this._polyCache.set(lightId, { sig: polySig, offsets, hasNearbyWall });
          skipped++;
          continue;
        }

        const edges = getEdgesForLight(lx, ly, dimPx);
        const { offsets, hasNearbyWall } = computeSingleLightPoly(lx, ly, dimPx, angle, rotation, useWalls, edges, fakeLevel, CSP);
        this._polyCache.set(lightId, { sig: polySig, offsets, hasNearbyWall });
        computed++;

        if ((performance.now() - sliceStart) >= budgetMs) {
          await yieldIdleSlice();
          sliceStart = performance.now();
        }
      }
    }

    if (shouldAbort?.() || (this._polyCacheGen || 0) !== cacheGen || (curSceneId && this._polyCacheSceneId !== curSceneId)) {
      return { computed, skipped, aborted: true };
    }
    if (computed > 0 && curSceneId) {
      this._hydratedPolyLevels.add(levelId);
      await this.persistPolyCacheToDB(worldId, curSceneId, [levelId]).catch(() => {});
    }
    return { computed, skipped, aborted: false };
  }

  _encodeDepthElev(meta, baseDepth = 1.0) {
    const aboveRoof = Number.isFinite(this.bakedRoofElevation) && (meta.elevation >= this.bakedRoofElevation);
    return aboveRoof ? (baseDepth + 10.0) : baseDepth;
  }

  /**
   * Re-map per-light elevations into Foundry v14's depthTexture [0..1] space
   * (encoding `aboveBakedRoof` as +10.0 so rooftop & upper-level lights are never cut by a lower level's bakedRoofMask).
   */
  syncDepthElevations(useDepth) {
    this.useDepthTexture = Boolean(useDepth);
    if (!this._monoBatch && this.chunkBatches.size === 0) return;

    const depthMask = this.useDepthTexture ? canvas.masks?.depth : null;
    if (depthMask) {
      if (canvas.primary?.sortDirty) canvas.primary.sortChildren();
      depthMask._elevationDirty = true;
      depthMask._update?.();
    }

    this._depthElevCheckMap.clear();
    const dirtyBatches = new Set();
    for (const meta of this.lightMetaById.values()) {
      const baseMapped = depthMask ? depthMask.mapElevation(meta.elevation) : 1.0;
      if (depthMask) this._depthElevCheckMap.set(meta.elevation, baseMapped);
      const encoded = this._encodeDepthElev(meta, baseMapped);
      const batch = meta.batch || this._monoBatch;
      const arr = batch?.depthElevArray;
      if (arr && Math.abs(arr[meta.vStart] - encoded) > 0.0001) {
        arr.fill(encoded, meta.vStart, meta.vStart + meta.vCount);
        dirtyBatches.add(batch);
      }
    }
    for (const batch of dirtyBatches) {
      batch.depthElevBuffer?.update();
    }
  }

  _checkDepthElevationsDirty() {
    if (!this.useDepthTexture || this._depthElevCheckMap.size === 0) return;
    const depthMask = canvas.masks?.depth;
    if (!depthMask) return;
    for (const [elev, lastMapped] of this._depthElevCheckMap) {
      if (Math.abs(depthMask.mapElevation(elev) - lastMapped) > 0.0001) {
        this.syncDepthElevations(true);
        return;
      }
    }
  }

  _cullBatch(batch, x0, y0, x1, y1, allowVisible) {
    if (!batch?.indexBuffer || !batch.illumMesh || !batch.colorMesh) return false;
    const prevVis = Boolean(batch.illumMesh.visible || batch.colorMesh.visible);
    if (!allowVisible) {
      batch.illumMesh.visible = false;
      batch.colorMesh.visible = false;
      return prevVis;
    }
    const cb = batch._lastCullBox;
    const vw = x1 - x0;
    const vh = y1 - y0;
    const activeCount = batch.activeCount ?? batch.activeLightsCount ?? 0;
    if (
      cb && batch._hasVisKey &&
      x0 >= cb.x0 && y0 >= cb.y0 && x1 <= cb.x1 && y1 <= cb.y1 &&
      (cb.x1 - cb.x0) <= vw * 1.5 + 1800 && (cb.y1 - cb.y0) <= vh * 1.5 + 1800
    ) {
      const hasVisible = batch.visibleIndexCount > 0 && activeCount > 0;
      const { illumDisabled, colorDisabled } = this._getVisionModeDisabled();
      batch.illumMesh.visible = hasVisible && !illumDisabled;
      batch.colorMesh.visible = hasVisible && !colorDisabled;
      return (batch.illumMesh.visible || batch.colorMesh.visible) !== prevVis;
    }
    const HYST_PX = 450;
    const cx0 = x0 - HYST_PX;
    const cy0 = y0 - HYST_PX;
    const cx1 = x1 + HYST_PX;
    const cy1 = y1 + HYST_PX;
    batch._lastCullBox = { x0: cx0, y0: cy0, x1: cx1, y1: cy1 };

    const sectors = batch.sectorBounds;
    const totalSec = sectors.length;
    let visCount = 0;
    let h1 = 2166136261 >>> 0;
    let h2 = 0;
    for (let i = 0; i < totalSec; i++) {
      const s = sectors[i];
      if (s.maxX >= cx0 && s.minX <= cx1 && s.maxY >= cy0 && s.minY <= cy1) {
        visCount++;
        h1 = Math.imul(h1 ^ i, 16777619) >>> 0;
        h2 = ((h2 << 5) - h2 + i + 1) | 0;
      }
    }
    if (!batch._hasVisKey || visCount !== batch._lastVisCount || h1 !== batch._lastVisH1 || h2 !== batch._lastVisH2) {
      batch._hasVisKey = true;
      batch._lastVisCount = visCount;
      batch._lastVisH1 = h1;
      batch._lastVisH2 = h2;
      let cursor = 0;
      if (visCount === totalSec && totalSec > 0) {
        batch.visibleIndices.set(batch.allIndices, 0);
        cursor = batch.allIndices.length;
      } else if (visCount > 0) {
        for (let i = 0; i < totalSec; i++) {
          const s = sectors[i];
          if (s.maxX >= cx0 && s.minX <= cx1 && s.maxY >= cy0 && s.minY <= cy1) {
            batch.visibleIndices.set(
              batch.allIndices.subarray(s.idxStart, s.idxStart + s.idxCount),
              cursor
            );
            cursor += s.idxCount;
          }
        }
      }
      batch.visibleIndexCount = cursor;
      batch.illumMesh.size = cursor;
      batch.colorMesh.size = cursor;
      if (cursor > 0) batch.indexBuffer.update();
    }
    const hasVisible = batch.visibleIndexCount > 0 && activeCount > 0;
    const { illumDisabled, colorDisabled } = this._getVisionModeDisabled();
    batch.illumMesh.visible = hasVisible && !illumDisabled;
    batch.colorMesh.visible = hasVisible && !colorDisabled;
    return (batch.illumMesh.visible || batch.colorMesh.visible) !== prevVis;
  }

  /**
   * Queue a loaded world chunk for non-blocking time-sliced GPU light baking (<= 6ms per animation frame).
   * If `chunkData.bakedPolys` is precomputed, skips `ClockwiseSweepPolygon` entirely (< 1ms upload).
   */
  queueChunkBake(layer, chunkKey, chunkData) {
    if (!layer?.level || !chunkData?.sectors) return;
    const level = layer.level;
    const levelId = level.id;
    const fullKey = `${levelId}::${chunkKey}`;
    this.detachChunk(levelId, chunkKey);

    const EdgeCls = foundry.canvas.geometry.edges.Edge;
    const sectors = chunkData.sectors;
    const allLevelSectors = layer.spec?.sectors || sectors;
    const overlays = layer.spec?.overlays || chunkData.overlays || {};
    const sectorEntries = Object.entries(sectors).filter(([, s]) => s?.l?.length);
    if (sectorEntries.length === 0) return;

    const nativeEdges = this._collectNativeWallEdges(levelId, EdgeCls);
    const hasEditsOnLevel = Boolean(this._hasLevelEditsFn?.(levelId));

    const pxPerFt = this._buildPxPerFt || 20;
    const simSectorPx = layer.simSectorPx || layer.spec?.simSectorPx || ((layer.worldPx && layer.simGrid) ? (layer.worldPx / layer.simGrid) : 0);
    // Avoid rebuilding walls across all 8 chunks when there are no wallEdits on this level:
    // index this chunk's sectors + a neighbor ring sized to cover the widest light in the chunk (min 2 sectors)
    let maxLightDimPx = 0;
    for (let si = 0; si < sectorEntries.length; si++) {
      const lights = sectorEntries[si][1]?.l;
      if (!lights) continue;
      for (let li = 0; li < lights.length; li++) {
        const raw = lights[li];
        const dPx = Math.max(raw[2] || 0, raw[3] || 0) * pxPerFt;
        if (dPx > maxLightDimPx) maxLightDimPx = dPx;
      }
    }
    const wallRing = simSectorPx > 0 ? Math.max(2, Math.ceil(maxLightDimPx / simSectorPx)) : 2;
    let wallSourceSectors;
    if (hasEditsOnLevel || allLevelSectors === sectors || wallRing >= 4) {
      wallSourceSectors = allLevelSectors === sectors ? sectors : { ...allLevelSectors, ...sectors };
    } else {
      wallSourceSectors = { ...sectors };
      for (const [sk] of sectorEntries) {
        const [sx, sy] = sk.split("_").map(Number);
        for (let dy = -wallRing; dy <= wallRing; dy++) {
          for (let dx = -wallRing; dx <= wallRing; dx++) {
            const nsk = `${sx + dx}_${sy + dy}`;
            if (!wallSourceSectors[nsk] && allLevelSectors[nsk]) wallSourceSectors[nsk] = allLevelSectors[nsk];
          }
        }
      }
    }
    const sectorEdges = buildSectorEdgeMap(wallSourceSectors, levelId, pxPerFt, EdgeCls, this._resolveWallFn, simSectorPx);

    const worldSpan = layer.worldPx || 100000;
    const b = chunkData.bounds || { x: 0, y: 0, w: worldSpan, h: worldSpan };
    const padB = LIGHT_PAD_WORLD_PX;
    const obMinX = Math.min(-padB, b.x - padB);
    const obMinY = Math.min(-padB, b.y - padB);
    const obMaxX = Math.max(worldSpan + padB, b.x + b.w + padB);
    const obMaxY = Math.max(worldSpan + padB, b.y + b.h + padB);
    const outerBounds = [
      new EdgeCls({ x: obMinX, y: obMinY }, { x: obMaxX, y: obMinY }, { id: "cb_t", type: "outerBounds" }),
      new EdgeCls({ x: obMaxX, y: obMinY }, { x: obMaxX, y: obMaxY }, { id: "cb_r", type: "outerBounds" }),
      new EdgeCls({ x: obMaxX, y: obMaxY }, { x: obMinX, y: obMaxY }, { id: "cb_b", type: "outerBounds" }),
      new EdgeCls({ x: obMinX, y: obMaxY }, { x: obMinX, y: obMinY }, { id: "cb_l", type: "outerBounds" })
    ];
    const { localEdgeStore, fakeLevel } = createLocalFakeLevel(level, worldSpan, levelId, EdgeCls, outerBounds);

    this._chunkBakeQueue.push({
      gen: this._chunkBakeGen,
      fullKey,
      chunkKey,
      levelId,
      level,
      simSectorPx,
      sectors,
      allLevelSectors,
      overlays,
      tiles: layer.spec?.tiles || chunkData.tiles || null,
      nativeEdges,
      hasEditsOnLevel,
      bakedPolys: chunkData.bakedPolys || null,
      sectorEntries,
      sectorEdges,
      localEdgeStore,
      fakeLevel,
      secIdx: 0,
      centersArr: [],
      offsetsArr: [],
      paramsArr: [],
      colorsArr: [],
      stylesArr: [],
      indicesArr: [],
      sectorBounds: [],
      metas: [],
      vertCursor: 0
    });
    this._scheduleChunkBakePump();
  }

  _scheduleChunkBakePump() {
    if (this._chunkBakeRaf !== null || this._chunkBakeQueue.length === 0) return;
    const useRaf = typeof requestAnimationFrame === "function";
    this._chunkBakeIsTimer = !useRaf;
    const sched = useRaf ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    this._chunkBakeRaf = sched(() => {
      this._chunkBakeRaf = null;
      this._chunkBakeIsTimer = false;
      this._pumpChunkBakeQueue();
    });
  }

  _pumpChunkBakeQueue() {
    const isMoving = Boolean(globalThis.Boundless?.isActivelyMoving?.());
    const budgetMs = isMoving ? 1.5 : 2.5; // Keep chunk shadow baking well inside a 120 FPS (8.33ms) frame
    const startMs = performance.now();
    const CSP = foundry.canvas.geometry.ClockwiseSweepPolygon;
    const pxPerFt = this._buildPxPerFt || 20;
    let didWork = false;

    while (this._chunkBakeQueue.length > 0 && (!didWork || (performance.now() - startMs) < budgetMs)) {
      const job = this._chunkBakeQueue[0];
      if (job.gen !== this._chunkBakeGen) {
        this._chunkBakeQueue.shift();
        continue;
      }

      const defaultLightElev = getLevelBaseElevation(job.level) + 6;
      const topElev = getLevelRoofElevation(job.level);

      while ((job.curSec || job.secIdx < job.sectorEntries.length) && (!didWork || (performance.now() - startMs) < budgetMs)) {
        if (!job.curSec) {
          const [sk, sec] = job.sectorEntries[job.secIdx++];
          const [sx, sy] = sk.split("_").map(Number);
          job.curSec = {
            sk,
            sec,
            sx,
            sy,
            localEdges: collectEdgesInRadius(job.sectorEdges, job.nativeEdges, 0, 0, 0, 0, sx, sy),
            idxStart: job.indicesArr.length,
            minX: Infinity,
            minY: Infinity,
            maxX: -Infinity,
            maxY: -Infinity,
            lightIdx: 0
          };
        }
        const cs = job.curSec;
        const { sk, sec, sx, sy, localEdges } = cs;

        for (; cs.lightIdx < sec.l.length; cs.lightIdx++) {
          if (didWork && (performance.now() - startMs) >= budgetMs) break;
          didWork = true;
          const li = cs.lightIdx;
          const raw = sec.l[li];
          const extra = raw[8] && typeof raw[8] === "object" ? raw[8] : null;
          const resolved = this._resolveLightFn
            ? this._resolveLightFn(job.levelId, sk, li, raw, job.level)
            : {
                x: raw[0], y: raw[1], dim: raw[2], bright: raw[3],
                color: raw[4], alpha: raw[5] ?? 0.5, anim: raw[6] || "",
                elevation: Number.isFinite(raw[7]) ? raw[7] : defaultLightElev,
                hidden: Boolean(extra?.hidden),
                walls: extra?.walls !== false,
                angle: extra?.angle ?? 360,
                rotation: extra?.rotation ?? 0,
                darkMin: extra?.darkMin ?? 0,
                darkMax: extra?.darkMax ?? 1,
                ...extractLightStyle(extra)
              };
          if (!resolved || resolved.hidden) continue;
          const lx = resolved.x, ly = resolved.y;
          const dimPx = Math.max(resolved.dim || 0, resolved.bright || 0) * pxPerFt;
          const angle = resolved.angle ?? 360;
          const rotation = resolved.rotation ?? 0;
          const useWalls = resolved.walls !== false;
          const darkMin = resolved.darkMin ?? 0;
          const darkMax = resolved.darkMax ?? 1;
          const style = extractLightStyle(resolved);
          const shaderAtt = computeShaderAttenuation(style.attenuation);
          if (dimPx <= 0 || angle <= 0) continue;

          const elevation = Number.isFinite(resolved.elevation) ? resolved.elevation : defaultLightElev;
          const ratio = Math.min(1, ((resolved.bright || 0) * pxPerFt) / dimPx);
          const aVal = resolved.alpha ?? 0.5;
          let r = 0, g = 0, b = 0;
          if (resolved.color) {
            const rgb = resolveColorRgb(resolved.color);
            r = rgb[0]; g = rgb[1]; b = rgb[2];
          }
          const basePhase = Math.abs(Math.sin(lx * 0.0137 + ly * 0.0193 + elevation * 0.31) * 100.0);
          let hasNearbyWall = false;
          let offsets = null;
          const canUsePrebaked = !job.hasEditsOnLevel && job.nativeEdges.length === 0 && useWalls && angle >= 360;
          const prebaked = canUsePrebaked ? (job.bakedPolys?.[`${sk}_${li}`] || null) : null;
          if (Array.isArray(prebaked) && prebaked.length >= 6) {
            offsets = prebaked;
          } else {
            const lightEdges = (job.simSectorPx > 0 && (dimPx > job.simSectorPx || Math.floor(lx / job.simSectorPx) !== sx || Math.floor(ly / job.simSectorPx) !== sy))
              ? collectEdgesInRadius(job.sectorEdges, job.nativeEdges, lx, ly, dimPx, job.simSectorPx, sx, sy)
              : localEdges;
            job.localEdgeStore._list = lightEdges;
            const computed = computeSingleLightPoly(lx, ly, dimPx, angle, rotation, useWalls, lightEdges, job.fakeLevel, CSP);
            offsets = computed.offsets;
            hasNearbyWall = computed.hasNearbyWall;
          }
          const canRotateCone = angle < 360 && !(useWalls && hasNearbyWall);
          const phase = encodeLightAnimPhase(resolved.anim, basePhase, canRotateCone);
          const effAlpha = aVal * getAnimColorationGain(resolved.anim);

          const vStart = job.vertCursor;
          appendLightGeometry(job, lx, ly, dimPx, ratio, effAlpha, phase, r, g, b, shaderAtt, style, offsets);
          const isIndoor = isLightIndoor(lx, ly, elevation, topElev, job.overlays, job.sectors, job.allLevelSectors, job.simSectorPx, sx, sy, job.tiles);

          if (darkMin > 0 || darkMax < 1) this._hasDarknessRangedLights = true;
          const lightId = `${job.levelId}::${sk}_${li}`;
          const suppressed = Boolean(this._isSuppressedFn?.(lightId));
          const sharedKey = extra?.gid
            ? `g:${extra.gid}`
            : `f:${lx}|${ly}|${resolved.dim}|${resolved.bright}|${elevation}|${resolved.color || ""}|${aVal}|${angle}|${rotation}|${resolved.anim || ""}`;
          const rawEntry = [lx, ly, resolved.dim, resolved.bright, resolved.color, aVal, resolved.anim, elevation];
          if (extra) rawEntry.push(extra);
          job.metas.push({
            id: lightId,
            levelId: job.levelId,
            sharedKey,
            sharedSuppressed: false,
            elevation, sk, lx, ly, dimPx,
            vStart, vCount: job.vertCursor - vStart,
            weight: 1.0, baseWeight: suppressed ? 0.0 : 1.0, isIndoor,
            walls: useWalls, angle, rotation, darkMin, darkMax,
            speed: style.speed, intensity: style.intensity, reverse: Boolean(resolved.reverse ?? extra?.reverse),
            coloration: style.coloration, attenuation: style.attenuation, luminosity: style.luminosity,
            shadows: Number.isFinite(Number(resolved.shadows ?? extra?.shadows)) ? Number(resolved.shadows ?? extra?.shadows) : 0,
            contrast: Number.isFinite(Number(resolved.contrast ?? extra?.contrast)) ? Number(resolved.contrast ?? extra?.contrast) : 0,
            saturation: Number.isFinite(Number(resolved.saturation ?? extra?.saturation)) ? Number(resolved.saturation ?? extra?.saturation) : 0,
            raw: rawEntry
          });
          if (lx - dimPx < cs.minX) cs.minX = lx - dimPx;
          if (ly - dimPx < cs.minY) cs.minY = ly - dimPx;
          if (lx + dimPx > cs.maxX) cs.maxX = lx + dimPx;
          if (ly + dimPx > cs.maxY) cs.maxY = ly + dimPx;
        }

        if (cs.lightIdx >= sec.l.length) {
          const idxCount = job.indicesArr.length - cs.idxStart;
          if (idxCount > 0) {
            job.sectorBounds.push({
              levelId: job.levelId, sk,
              minX: cs.minX, minY: cs.minY, maxX: cs.maxX, maxY: cs.maxY,
              idxStart: cs.idxStart, idxCount
            });
          }
          job.curSec = null;
        }
      }

      if (!job.curSec && job.secIdx >= job.sectorEntries.length) {
        if (didWork && (performance.now() - startMs) >= budgetMs) {
          // Defer GPU geometry finalization & perception hook to the next animation frame
          break;
        }
        this._chunkBakeQueue.shift();
        this._finalizeChunkBatch(job);
        didWork = true;
      }
    }

    if (this._chunkBakeQueue.length > 0) {
      this._scheduleChunkBakePump();
    }
  }

  _finalizeChunkBatch(job) {
    if (job.gen !== this._chunkBakeGen || job.vertCursor === 0 || job.indicesArr.length === 0) return;
    this._ensureShaders();

    const weights = new Float32Array(job.vertCursor);
    weights.fill(1.0);
    const depthElevs = new Float32Array(job.vertCursor);
    const depthMask = this.useDepthTexture ? canvas.masks?.depth : null;
    let otherBatchesStale = false;
    if (depthMask) {
      if (canvas.primary?.sortDirty) canvas.primary.sortChildren();
      depthMask._elevationDirty = true;
      depthMask._update?.();
      const hadOtherBatches = this.chunkBatches.size > 0 || Boolean(this.depthElevArray && this.depthElevBuffer);
      for (const meta of job.metas) {
        const mapped = depthMask.mapElevation(meta.elevation);
        const prev = this._depthElevCheckMap.get(meta.elevation);
        if (hadOtherBatches && prev !== undefined && Math.abs(prev - mapped) > 0.0001) {
          otherBatchesStale = true;
        }
        this._depthElevCheckMap.set(meta.elevation, mapped);
        depthElevs.fill(this._encodeDepthElev(meta, mapped), meta.vStart, meta.vStart + meta.vCount);
      }
    } else {
      for (const meta of job.metas) {
        depthElevs.fill(this._encodeDepthElev(meta, 1.0), meta.vStart, meta.vStart + meta.vCount);
      }
    }
    const batch = this._createMeshBatch({
      key: job.fullKey,
      levelId: job.levelId,
      vertCursor: job.vertCursor,
      centersArr: job.centersArr,
      offsetsArr: job.offsetsArr,
      paramsArr: job.paramsArr,
      colorsArr: job.colorsArr,
      stylesArr: job.stylesArr,
      indicesArr: job.indicesArr,
      sectorBounds: job.sectorBounds,
      weights,
      depthElevs
    });
    const { weightBuffer, illumMesh, colorMesh } = batch;

    let addedLights = 0;
    const dirtyPrevBatches = new Set();
    const touchedSharedKeys = new Set();
    for (const meta of job.metas) {
      const prevMeta = this.lightMetaById.get(meta.id);
      if (prevMeta && prevMeta.batch && prevMeta.batch !== batch) {
        // Retire duplicate border-sector light from the previous chunk so it doesn't leak GPU light or counters
        if (prevMeta.sharedKey) {
          this._sharedLightGroups.get(prevMeta.sharedKey)?.delete(prevMeta);
          touchedSharedKeys.add(prevMeta.sharedKey);
        }
        this.sharedLightAlias.delete(prevMeta.id);
        if (prevMeta.weight > 0.001) {
          this.activeLightsCount = Math.max(0, this.activeLightsCount - 1);
          prevMeta.batch.activeCount = Math.max(0, prevMeta.batch.activeCount - 1);
        }
        prevMeta.weight = 0;
        prevMeta.batch.weightArray?.fill?.(0, prevMeta.vStart, prevMeta.vStart + prevMeta.vCount);
        prevMeta.batch.weightsDirty = true;
        dirtyPrevBatches.add(prevMeta.batch);
        this.totalLights = Math.max(0, this.totalLights - 1);
      }
      meta.batch = batch;
      meta.baseWeight = this._isSuppressedFn?.(meta.id) ? 0.0 : 1.0;
      batch.lightIds.push(meta.id);
      this.lightMetaById.set(meta.id, meta);
      addedLights++;
      if (meta.sharedKey) {
        let grp = this._sharedLightGroups.get(meta.sharedKey);
        if (!grp) { grp = new Set(); this._sharedLightGroups.set(meta.sharedKey, grp); }
        grp.add(meta);
        if (grp.size > 1) touchedSharedKeys.add(meta.sharedKey);
      }
      const eff = this._computeEffectiveWeight(meta);
      meta.weight = eff;
      if (eff > 0.001) {
        batch.activeCount++;
      }
      if (eff !== 1.0) {
        weights.fill(eff, meta.vStart, meta.vStart + meta.vCount);
        batch.weightsDirty = true;
      }
    }
    this.totalLights += addedLights;
    this.activeLightsCount += batch.activeCount;
    for (const sk of touchedSharedKeys) {
      this._reconcileSharedGroup(sk, dirtyPrevBatches);
    }
    const showDetailSync = !this.macroBatch || !this._lastVp || getEffectiveScale(this._lastVp.scale) >= 0.020;
    const { illumDisabled: vmIllumOff, colorDisabled: vmColorOff } = this._getVisionModeDisabled();
    for (const pb of dirtyPrevBatches) {
      if (pb.weightsDirty) {
        pb.weightBuffer?.update?.();
        pb.weightsDirty = false;
        const hasVis = showDetailSync && pb.visibleIndexCount > 0 && pb.activeCount > 0;
        if (pb.illumMesh) pb.illumMesh.visible = hasVis && !vmIllumOff;
        if (pb.colorMesh) pb.colorMesh.visible = hasVis && !vmColorOff;
      }
    }
    if (batch.weightsDirty) {
      weightBuffer.update();
      batch.weightsDirty = false;
    }

    this.chunkBatches.set(job.fullKey, batch);
    if (otherBatchesStale) this.syncDepthElevations(true);
    this.totalVertices += job.vertCursor;

    const initVis = batch.activeCount > 0 && Boolean(this._lastVp);
    illumMesh.visible = initVis && !vmIllumOff;
    colorMesh.visible = initVis && !vmColorOff;

    const effects = this._effects || canvas?.effects;
    if (effects) this._attachSingleBatch(batch, effects);
    if (this._lastVp) {
      const vp = this._lastVp;
      const effScale = getEffectiveScale(vp.scale);
      const showDetail = !this.macroBatch || effScale >= 0.020;
      this._cullBatch(batch, vp.x0 - LIGHT_PAD_WORLD_PX, vp.y0 - LIGHT_PAD_WORLD_PX, vp.x1 + LIGHT_PAD_WORLD_PX, vp.y1 + LIGHT_PAD_WORLD_PX, showDetail);
      this._updateMacroCrossfade(vp.scale);
    }
    this._onBatchChanged?.();
    this._onChunkBaked?.(job.levelId, job.chunkKey);
  }

  detachChunk(levelId, chunkKey) {
    const fullKey = `${levelId}::${chunkKey}`;
    // Cancel queued bake if still pending
    this._chunkBakeQueue = this._chunkBakeQueue.filter(j => j.fullKey !== fullKey);

    const batch = this.chunkBatches.get(fullKey);
    if (!batch) return;
    this.chunkBatches.delete(fullKey);

    const touchedSharedKeys = new Set();
    for (const lid of batch.lightIds) {
      const meta = this.lightMetaById.get(lid);
      if (meta && meta.batch === batch) {
        if (meta.sharedKey) {
          this._sharedLightGroups.get(meta.sharedKey)?.delete(meta);
          touchedSharedKeys.add(meta.sharedKey);
        }
        this.sharedLightAlias.delete(lid);
        if (meta.weight > 0.001) this.activeLightsCount = Math.max(0, this.activeLightsCount - 1);
        this.totalLights = Math.max(0, this.totalLights - 1);
        this.lightMetaById.delete(lid);
      }
    }
    if (touchedSharedKeys.size > 0) {
      const dirtyOtherBatches = new Set();
      for (const sk of touchedSharedKeys) {
        this._reconcileSharedGroup(sk, dirtyOtherBatches);
      }
      const showDetailSync = !this.macroBatch || !this._lastVp || getEffectiveScale(this._lastVp.scale) >= 0.020;
      const { illumDisabled: vmIllumOff, colorDisabled: vmColorOff } = this._getVisionModeDisabled();
      for (const ob of dirtyOtherBatches) {
        if (ob.weightsDirty) {
          ob.weightBuffer?.update?.();
          ob.weightsDirty = false;
          const hasVis = showDetailSync && ob.visibleIndexCount > 0 && ob.activeCount > 0;
          if (ob.illumMesh) ob.illumMesh.visible = hasVis && !vmIllumOff;
          if (ob.colorMesh) ob.colorMesh.visible = hasVis && !vmColorOff;
        }
      }
    }
    this.totalVertices = Math.max(0, this.totalVertices - (batch.weightArray?.length || 0));

    this._destroyMeshBatch(batch);
    if (this._lastVp) this._updateMacroCrossfade(this._lastVp.scale);
    this._onBatchChanged?.();
  }

  _updateMacroCrossfade(scale) {
    const mb = this.macroBatch;
    if (!mb) return false;
    const prevVis = Boolean(mb.illumMesh.visible || mb.colorMesh.visible);
    const effScale = getEffectiveScale(scale);
    const showMacro = effScale < 0.036;
    if (!showMacro) {
      mb.illumMesh.visible = false;
      mb.colorMesh.visible = false;
      return prevVis;
    }
    // Smoothly fade orbital glow out across [0.018..0.035] (in 100-PPI equivalent scale) once detailed chunks are mounted
    const targetAlpha = this.chunkBatches.size > 0
      ? (1.0 - smoothstep(0.018, 0.035, effScale))
      : 1.0;
    if (Math.abs(targetAlpha - mb.lastAlpha) > 0.015) {
      mb.lastAlpha = targetAlpha;
      mb.weightArray.fill(targetAlpha);
      mb.weightBuffer.update();
    }
    const vis = targetAlpha > 0.01 && (mb.count > 0);
    const { illumDisabled, colorDisabled } = this._getVisionModeDisabled();
    mb.illumMesh.visible = vis && !illumDisabled;
    mb.colorMesh.visible = vis && !colorDisabled;
    return (mb.illumMesh.visible || mb.colorMesh.visible) !== prevVis;
  }

  hasVisibleLights() {
    if (this.illumMesh?.visible || this.colorMesh?.visible) return true;
    if (this.macroBatch?.illumMesh?.visible || this.macroBatch?.colorMesh?.visible) return true;
    for (const batch of this.chunkBatches.values()) {
      if (batch.illumMesh?.visible || batch.colorMesh?.visible) return true;
    }
    return false;
  }

  countAttachedColorMeshes(coloration) {
    if (!coloration) return 0;
    let count = 0;
    if (this.colorMesh?.parent === coloration) count++;
    if (this.macroBatch?.colorMesh?.parent === coloration) count++;
    for (const batch of this.chunkBatches.values()) {
      if (batch.colorMesh?.parent === coloration) count++;
    }
    return count;
  }

  updateViewport(vp) {
    this._lastVp = vp;
    const x0 = vp.x0 - LIGHT_PAD_WORLD_PX;
    const y0 = vp.y0 - LIGHT_PAD_WORLD_PX;
    const x1 = vp.x1 + LIGHT_PAD_WORLD_PX;
    const y1 = vp.y1 + LIGHT_PAD_WORLD_PX;

    let visChanged = false;
    if (this.macroBatch) {
      if (this._updateMacroCrossfade(vp.scale)) visChanged = true;
    }

    if (this.chunkBatches.size > 0) {
      const showDetail = !this.macroBatch || getEffectiveScale(vp.scale) >= 0.020;
      for (const batch of this.chunkBatches.values()) {
        if (this._cullBatch(batch, x0, y0, x1, y1, showDetail)) visChanged = true;
      }
    }

    const mono = this._monoBatch || (this.indexBuffer && this.illumMesh && this.colorMesh ? this : null);
    if (mono) {
      if (this._cullBatch(mono, x0, y0, x1, y1, true)) visChanged = true;
      this.visibleIndexCount = mono.visibleIndexCount;
      this.lastVisKey = mono._hasVisKey
        ? `${mono._lastVisCount}:${mono._lastVisH1}:${mono._lastVisH2}`
        : "";
    }

    if (visChanged) this._onBatchChanged?.();
  }

  _getEffectiveShaderTime() {
    if (canvas.effects?.animateLightSources === false) return -1.0;
    return (canvas.app?.ticker?.lastTime || 0) * 0.001;
  }

  invalidateUniformCache() {
    this._lastIllumShader = null;
    this._lastIllumTick = -1;
    this._lastColorShader = null;
    this._lastColorTick = -1;
    if (this.illumShader?.uniforms && !isTextureUsable(this.bakedRoofMask)) {
      this.illumShader.uniforms.uUseBakedRoofMask = false;
      this.illumShader.uniforms.uBakedRoofMask = PIXI.Texture.EMPTY;
    }
    if (this.colorShader?.uniforms && !isTextureUsable(this.bakedRoofMask)) {
      this.colorShader.uniforms.uUseBakedRoofMask = false;
      this.colorShader.uniforms.uBakedRoofMask = PIXI.Texture.EMPTY;
    }
  }

  _updateIllumUniforms() {
    const u = this.illumShader?.uniforms;
    if (!u || !canvas?.ready) return;
    const tickTime = canvas.app?.ticker?.lastTime ?? -1;
    const scale = canvas.stage?.scale?.x || 1;
    const sw = canvas.screenDimensions?.[0] || 1;
    const sh = canvas.screenDimensions?.[1] || 1;
    const dark = canvas.environment?.darknessLevel ?? 0;
    const animOn = canvas.effects?.animateLightSources !== false;
    const dynDark = Boolean(canvas.effects?.illumination?.hasDynamicDarknessLevel);
    const illumTex = canvas.effects?.illumination?.renderTexture ?? null;
    const depthTexCur = canvas.masks?.depth?.renderTexture ?? null;
    const roofMaskUsable = Boolean(this.useBakedRoofMask && isTextureUsable(this.bakedRoofMask));
    const ssCurve = globalThis.showstopper?.immersiveVision?.getLightCurve?.();
    const ssSoft = ssCurve ? (Number(ssCurve.softEdge) || 0) : 0;
    const ssPhoto = ssCurve ? (Number(ssCurve.photo) || 0) : 0;
    // Deduplicate across up to 9 chunk meshes sharing the same illumShader in a single render frame
    if (
      tickTime > 0 &&
      this._lastIllumShader === this.illumShader &&
      tickTime === this._lastIllumTick &&
      scale === this._lastIllumScale &&
      sw === this._lastIllumSw &&
      sh === this._lastIllumSh &&
      dark === this._lastIllumDark &&
      animOn === this._lastIllumAnim &&
      dynDark === this._lastIllumDyn &&
      this.useDepthTexture === this._lastIllumDepth &&
      roofMaskUsable === this._lastIllumRoof &&
      this.bakedRoofMask === this._lastIllumRoofTex &&
      this.bakedRoofRepeat === this._lastIllumRoofRep &&
      illumTex === this._lastIllumTex &&
      depthTexCur === this._lastIllumDepthTex &&
      ssSoft === this._lastIllumSsSoft &&
      ssPhoto === this._lastIllumSsPhoto
    ) {
      return;
    }
    this._lastIllumShader = this.illumShader;
    this._lastIllumTick = tickTime;
    this._lastIllumScale = scale;
    this._lastIllumSw = sw;
    this._lastIllumSh = sh;
    this._lastIllumDark = dark;
    this._lastIllumAnim = animOn;
    this._lastIllumDyn = dynDark;
    this._lastIllumDepth = this.useDepthTexture;
    this._lastIllumRoof = roofMaskUsable;
    this._lastIllumRoofTex = this.bakedRoofMask;
    this._lastIllumRoofRep = this.bakedRoofRepeat;
    this._lastIllumTex = illumTex;
    this._lastIllumDepthTex = depthTexCur;
    this._lastIllumSsSoft = ssSoft;
    this._lastIllumSsPhoto = ssPhoto;

    this._checkDepthElevationsDirty();
    u.uTime = this._getEffectiveShaderTime();
    u.uStageScale = scale;
    u.uScreenDimensions[0] = sw;
    u.uScreenDimensions[1] = sh;
    u.uSsSoftEdge = ssSoft;
    u.uSsPhotoStrength = ssPhoto;

    const illum = canvas.effects?.illumination;
    const isDynamic = Boolean(illum?.hasDynamicDarknessLevel && isTextureUsable(illum?.renderTexture));
    u.uHasDarknessTexture = isDynamic;
    u.uDarknessLevelTexture = isDynamic ? illum.renderTexture : PIXI.Texture.EMPTY;

    const depthTex = canvas.masks?.depth?.renderTexture;
    u.uUseDepthTexture = Boolean(this.useDepthTexture && isTextureUsable(depthTex));
    u.uDepthTexture = u.uUseDepthTexture ? depthTex : PIXI.Texture.EMPTY;

    const hasRoofMask = Boolean(this.useBakedRoofMask && isTextureUsable(this.bakedRoofMask));
    u.uUseBakedRoofMask = hasRoofMask;
    u.uBakedRoofMask = hasRoofMask ? this.bakedRoofMask : PIXI.Texture.EMPTY;
    if (hasRoofMask) {
      u.uBakedRoofRepeat = this.bakedRoofRepeat;
    }

    const c = canvas.colors;
    const dl = u.uAmbientDaylight;
    const dk = u.uAmbientDarkness;
    const br = u.uAmbientBrightest;
    if (c?.ambientDaylight) c.ambientDaylight.applyRGB(dl);
    if (c?.ambientDarkness) c.ambientDarkness.applyRGB(dk);
    if (c?.ambientBrightest) c.ambientBrightest.applyRGB(br);

    const w = canvas.environment?.weights;
    if (w) {
      u.uWeights[0] = w.dark;
      u.uWeights[1] = w.halfdark;
      u.uWeights[2] = w.dim;
      u.uWeights[3] = w.bright;
    }

    // Respect VisionMode activeLightingOptions (e.g. Blindness / Darkvision illumination overrides)
    const { illumDisabled } = this._getVisionModeDisabled();
    if (illumDisabled && this.illumMesh) {
      this.illumMesh.visible = false;
    }

    if (!isDynamic) {
      const d = canvas.environment?.darknessLevel ?? 0;
      const wBright = u.uWeights[3];
      const wDim = u.uWeights[2];
      const sBg = u.uStaticBg;
      const sBr = u.uStaticBright;
      const sDm = u.uStaticDim;
      for (let i = 0; i < 3; i++) {
        const bg = dl[i] + (dk[i] - dl[i]) * d;
        const bright = Math.max(bg, bg + (br[i] - bg) * wBright);
        const dim = Math.max(bg, bg + (bright - bg) * wDim);
        sBg[i] = bg;
        sBr[i] = bright;
        sDm[i] = dim;
      }
    }
  }

  _updateColorUniforms() {
    const u = this.colorShader?.uniforms;
    if (!u || !canvas?.ready) return;
    const tickTime = canvas.app?.ticker?.lastTime ?? -1;
    const scale = canvas.stage?.scale?.x || 1;
    const sw = canvas.screenDimensions?.[0] || 1;
    const sh = canvas.screenDimensions?.[1] || 1;
    const animOn = canvas.effects?.animateLightSources !== false;
    const primTexCur = canvas.primary?.renderTexture ?? null;
    const depthTexCur = canvas.masks?.depth?.renderTexture ?? null;
    const roofMaskUsable = Boolean(this.useBakedRoofMask && isTextureUsable(this.bakedRoofMask));
    const ssCurve = globalThis.showstopper?.immersiveVision?.getLightCurve?.();
    const ssSoft = ssCurve ? (Number(ssCurve.softEdge) || 0) : 0;
    const ssPhoto = ssCurve ? (Number(ssCurve.photo) || 0) : 0;
    if (
      tickTime > 0 &&
      this._lastColorShader === this.colorShader &&
      tickTime === this._lastColorTick &&
      scale === this._lastColorScale &&
      sw === this._lastColorSw &&
      sh === this._lastColorSh &&
      animOn === this._lastColorAnim &&
      this.useDepthTexture === this._lastColorDepth &&
      roofMaskUsable === this._lastColorRoof &&
      this.bakedRoofMask === this._lastColorRoofTex &&
      this.bakedRoofRepeat === this._lastColorRoofRep &&
      primTexCur === this._lastColorPrimTex &&
      depthTexCur === this._lastColorDepthTex &&
      ssSoft === this._lastColorSsSoft &&
      ssPhoto === this._lastColorSsPhoto
    ) {
      return;
    }
    this._lastColorShader = this.colorShader;
    this._lastColorTick = tickTime;
    this._lastColorScale = scale;
    this._lastColorSw = sw;
    this._lastColorSh = sh;
    this._lastColorAnim = animOn;
    this._lastColorDepth = this.useDepthTexture;
    this._lastColorRoof = roofMaskUsable;
    this._lastColorRoofTex = this.bakedRoofMask;
    this._lastColorRoofRep = this.bakedRoofRepeat;
    this._lastColorPrimTex = primTexCur;
    this._lastColorDepthTex = depthTexCur;
    this._lastColorSsSoft = ssSoft;
    this._lastColorSsPhoto = ssPhoto;

    this._checkDepthElevationsDirty();
    u.uTime = this._getEffectiveShaderTime();
    u.uStageScale = scale;
    u.uScreenDimensions[0] = sw;
    u.uScreenDimensions[1] = sh;
    u.uSsSoftEdge = ssSoft;
    u.uSsPhotoStrength = ssPhoto;

    const primTex = canvas.primary?.renderTexture;
    const hasPrim = isTextureUsable(primTex);
    u.uHasPrimaryTexture = hasPrim;
    u.uPrimaryTexture = hasPrim ? primTex : PIXI.Texture.WHITE;

    const depthTex = canvas.masks?.depth?.renderTexture;
    u.uUseDepthTexture = Boolean(this.useDepthTexture && isTextureUsable(depthTex));
    u.uDepthTexture = u.uUseDepthTexture ? depthTex : PIXI.Texture.EMPTY;

    const hasRoofMask = Boolean(this.useBakedRoofMask && isTextureUsable(this.bakedRoofMask));
    u.uUseBakedRoofMask = hasRoofMask;
    u.uBakedRoofMask = hasRoofMask ? this.bakedRoofMask : PIXI.Texture.EMPTY;
    if (hasRoofMask) {
      u.uBakedRoofRepeat = this.bakedRoofRepeat;
    }

    u.uMacroLift = smoothstep(0.14, 0.025, getEffectiveScale(scale));

    // Respect VisionMode activeLightingOptions for coloration (e.g. monochromatic Darkvision / Blindness)
    const { colorDisabled } = this._getVisionModeDisabled();
    if (colorDisabled && this.colorMesh) {
      this.colorMesh.visible = false;
    }
  }

  _getVisionModeDisabled() {
    const vmLight = canvas?.visibility?.visionModeData?.activeLightingOptions;
    return {
      illumDisabled: vmLight?.illumination?.visibility === 0,
      colorDisabled: vmLight?.coloration?.visibility === 0
    };
  }

  /**
   * Synchronize batch mesh visibility with active VisionMode options (Darkvision / Blindness)
   * across monolithic, chunked, and macro batches — called on sightRefresh/visibility changes
   * because PixiJS never invokes `shader.update` on a hidden mesh to turn it back on!
   */
  syncVisionModeVisibility() {
    const { illumDisabled, colorDisabled } = this._getVisionModeDisabled();
    const showDetail = !this.macroBatch || !this._lastVp || getEffectiveScale(this._lastVp.scale) >= 0.020;
    let changed = false;
    const applyBatch = (batch, allowDetail) => {
      if (!batch) return;
      const activeCount = batch.activeCount ?? batch.activeLightsCount ?? this.activeLightsCount ?? 0;
      const hasGeom = batch.visibleIndexCount > 0 && activeCount > 0 && allowDetail;
      if (batch.illumMesh && !batch.illumMesh.destroyed) {
        const nextIllum = hasGeom && !illumDisabled;
        if (batch.illumMesh.visible !== nextIllum) {
          batch.illumMesh.visible = nextIllum;
          changed = true;
        }
      }
      if (batch.colorMesh && !batch.colorMesh.destroyed) {
        const nextColor = hasGeom && !colorDisabled;
        if (batch.colorMesh.visible !== nextColor) {
          batch.colorMesh.visible = nextColor;
          changed = true;
        }
      }
    };
    if (this._monoBatch) applyBatch(this._monoBatch, true);
    for (const batch of this.chunkBatches.values()) {
      applyBatch(batch, showDetail);
    }
    if (this.macroBatch) {
      const prevMacroI = this.macroBatch.illumMesh?.visible;
      const prevMacroC = this.macroBatch.colorMesh?.visible;
      this._updateMacroCrossfade(this._lastVp?.scale ?? (canvas?.stage?.scale?.x || 1));
      if (this.macroBatch.illumMesh?.visible !== prevMacroI || this.macroBatch.colorMesh?.visible !== prevMacroC) {
        changed = true;
      }
    }
    if (changed) this._onBatchChanged?.();
  }

  _applyMetaEffectiveWeight(meta) {
    const eff = this._computeEffectiveWeight(meta);
    if (Math.abs(meta.weight - eff) <= 0.0005) return;
    const wasActive = meta.weight > 0.001;
    const isActive = eff > 0.001;
    const batch = meta.batch || this._monoBatch;
    if (wasActive !== isActive) {
      const delta = isActive ? 1 : -1;
      this.activeLightsCount += delta;
      if (batch) batch.activeCount += delta;
    }
    meta.weight = eff;
    if (batch?.weightArray) {
      batch.weightArray.fill(eff, meta.vStart, meta.vStart + meta.vCount);
      batch.weightsDirty = true;
      if (batch === this._monoBatch) this.weightsDirty = true;
    }
  }

  syncDarknessLevel(darkness) {
    const next = Number.isFinite(darkness) ? darkness : 0;
    const prev = this._currentDarkness;
    if (next === prev) return false;
    this._currentDarkness = next;
    if (!this._hasDarknessRangedLights) return false;
    if (!this.weightArray && this.chunkBatches.size === 0) return false;
    let thresholdCrossed = false;
    for (const meta of this.lightMetaById.values()) {
      if (meta.darkMin > 0 || meta.darkMax < 1) {
        const wasActive = prev >= meta.darkMin && prev <= meta.darkMax;
        const isActive = next >= meta.darkMin && next <= meta.darkMax;
        if (wasActive !== isActive) {
          thresholdCrossed = true;
          this._applyMetaEffectiveWeight(meta);
        }
      }
    }
    if (thresholdCrossed) this.flushWeights();
    return thresholdCrossed;
  }

  setLightWeight(lightId, weight) {
    const meta = this.lightMetaById.get(lightId) || this.lightMetaById.get(this.resolveLightId(lightId));
    if (!meta || (!meta.batch && !this.weightArray)) return;
    meta.baseWeight = Math.max(0, Math.min(1, weight));
    this._applyMetaEffectiveWeight(meta);
  }

  setBakedRoofMask(rt, { originX = 0, originY = 0, regionW = 100000, regionH = 100000, repeat = false, roofElevation = Infinity, roofLevelId = null } = {}) {
    const prevUse = this.useBakedRoofMask;
    const prevRoofLevelId = this.bakedRoofLevelId;
    if (this.bakedRoofMask && this.bakedRoofMask !== rt && !this.bakedRoofMask.destroyed) {
      this.bakedRoofMask.destroy(true);
    }
    this.bakedRoofMask = rt || null;
    if (!isTextureUsable(this.bakedRoofMask)) this.useBakedRoofMask = false;
    this.bakedRoofOrigin[0] = originX;
    this.bakedRoofOrigin[1] = originY;
    this.bakedRoofRegion[0] = Math.max(1, regionW);
    this.bakedRoofRegion[1] = Math.max(1, regionH);
    this.bakedRoofRepeat = Boolean(repeat);
    this.bakedRoofElevation = Number.isFinite(roofElevation) ? roofElevation : Infinity;
    this.bakedRoofLevelId = roofLevelId || null;
    this.invalidateUniformCache();
    this.syncDepthElevations(this.useDepthTexture);
    if ((this.useBakedRoofMask || prevUse) && (this.bakedRoofLevelId || prevRoofLevelId)) {
      this._refreshMultiLevelRoofMaskWeights();
    }
  }

  _refreshMultiLevelRoofMaskWeights() {
    if (!this.weightArray && this.chunkBatches.size === 0) return;
    let touched = false;
    for (const meta of this.lightMetaById.values()) {
      if (meta.isIndoor) {
        this._applyMetaEffectiveWeight(meta);
        touched = true;
      }
    }
    if (touched) this.flushWeights();
  }

  setUseBakedRoofMask(enabled) {
    const next = Boolean(enabled && isTextureUsable(this.bakedRoofMask));
    if (next === this.useBakedRoofMask) return;
    this.useBakedRoofMask = next;
    if (this.bakedRoofLevelId) this._refreshMultiLevelRoofMaskWeights();
  }

  disposeBakedRoofMask() {
    const hadMultiLevelMask = Boolean(this.useBakedRoofMask && this.bakedRoofLevelId);
    const hadRoofElev = Number.isFinite(this.bakedRoofElevation);
    this.useBakedRoofMask = false;
    this.bakedRoofElevation = Infinity;
    this.bakedRoofLevelId = null;
    if (this.bakedRoofMask && !this.bakedRoofMask.destroyed) {
      this.bakedRoofMask.destroy(true);
    }
    this.bakedRoofMask = null;
    this.invalidateUniformCache();
    if (hadRoofElev) this.syncDepthElevations(this.useDepthTexture);
    if (hadMultiLevelMask) this._refreshMultiLevelRoofMaskWeights();
  }

  setIndoorLightsHidden(hidden) {
    const next = Boolean(hidden);
    if (next === this.hideIndoorLights) return;
    this.hideIndoorLights = next;
    if (!this.weightArray && this.chunkBatches.size === 0) return;
    for (const meta of this.lightMetaById.values()) {
      if (meta.isIndoor) this._applyMetaEffectiveWeight(meta);
    }
    this.flushWeights();
  }

  flushWeights() {
    let visChanged = false;
    const { illumDisabled, colorDisabled } = this._getVisionModeDisabled();
    const flushOne = (batch, allowDetail) => {
      if (!batch?.weightsDirty || !batch.weightBuffer) return;
      batch.weightBuffer.update();
      batch.weightsDirty = false;
      if (batch === this._monoBatch) this.weightsDirty = false;
      const hasVisible = allowDetail && batch.visibleIndexCount > 0 && batch.activeCount > 0;
      const wantIllum = hasVisible && !illumDisabled;
      const wantColor = hasVisible && !colorDisabled;
      if (batch.illumMesh && batch.illumMesh.visible !== wantIllum) {
        batch.illumMesh.visible = wantIllum;
        visChanged = true;
      }
      if (batch.colorMesh && batch.colorMesh.visible !== wantColor) {
        batch.colorMesh.visible = wantColor;
        visChanged = true;
      }
    };
    if (this._monoBatch) flushOne(this._monoBatch, true);
    const showDetail = !this.macroBatch || !this._lastVp || getEffectiveScale(this._lastVp.scale) >= 0.020;
    for (const batch of this.chunkBatches.values()) {
      flushOne(batch, showDetail);
    }
    if (visChanged) this._onBatchChanged?.();
  }

  _attachSingleBatch(batch, effects) {
    if (!batch || !effects) return;
    const illumLights = effects.illumination?.lights;
    if (illumLights && batch.illumMesh && batch.illumMesh.parent !== illumLights) {
      illumLights.addChildAt(batch.illumMesh, 0);
    }
    const coloration = effects.coloration;
    if (coloration && batch.colorMesh) {
      if (batch.colorMesh.parent !== coloration) {
        const insertIdx = Math.min(1, coloration.children.length);
        coloration.addChildAt(batch.colorMesh, insertIdx);
      }
      if (batch.colorMesh.visible) coloration.visible = true;
    }
  }

  attachTo(effects) {
    if (!effects) return;
    this._effects = effects;
    this.flushWeights();

    if (this.macroBatch) this._attachSingleBatch(this.macroBatch, effects);
    for (const batch of this.chunkBatches.values()) this._attachSingleBatch(batch, effects);
    if (this._monoBatch) this._attachSingleBatch(this._monoBatch, effects);
    if (effects.coloration && this.hasVisibleLights()) {
      effects.coloration.visible = true;
    }
  }

  _destroyGeometry(geom) {
    if (!geom) return;
    if (Array.isArray(geom.buffers)) {
      for (const b of geom.buffers) {
        try { b?.destroy?.(); } catch {}
      }
    }
    try { geom.destroy(); } catch {}
  }

  destroy() {
    this._chunkBakeGen++;
    this._deferredBakeGen++;
    if (this._deferredBakeRaf !== null) {
      try {
        if (this._deferredBakeIsTimer) clearTimeout(this._deferredBakeRaf);
        else if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(this._deferredBakeRaf);
      } catch {}
      this._deferredBakeRaf = null;
      this._deferredBakeIsTimer = false;
    }
    this._chunkBakeQueue = [];
    if (this._chunkBakeRaf !== null) {
      try {
        if (this._chunkBakeIsTimer) clearTimeout(this._chunkBakeRaf);
        else if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(this._chunkBakeRaf);
      } catch {}
    }
    this._chunkBakeRaf = null;
    this._chunkBakeIsTimer = false;
    this._effects = null;
    this._lastVp = null;
    this._depthElevCheckMap.clear();
    this._hasDarknessRangedLights = false;
    this._resolveWallFn = null;
    this._resolveLightFn = null;
    this._getLevelCacheSigFn = null;
    this._isSuppressedFn = null;
    this._hasLevelEditsFn = null;
    this._onBatchChanged = null;
    this._onChunkBaked = null;

    if (this.macroBatch) {
      this._destroyMeshBatch(this.macroBatch);
      this.macroBatch = null;
    }
    for (const batch of this.chunkBatches.values()) {
      this._destroyMeshBatch(batch);
    }
    this.chunkBatches.clear();
    if (this._monoBatch) {
      this._destroyMeshBatch(this._monoBatch);
      this._monoBatch = null;
    }
    this.illumMesh = null;
    this.colorMesh = null;
    this.geometry = null;
    if (this.illumShader) {
      try { this.illumShader.destroy?.(); } catch {}
      this.illumShader = null;
    }
    if (this.colorShader) {
      try { this.colorShader.destroy?.(); } catch {}
      this.colorShader = null;
    }
    this.weightArray = null;
    this.weightBuffer = null;
    this.weightsDirty = false;
    this.depthElevArray = null;
    this.depthElevBuffer = null;
    this.allIndices = null;
    this.visibleIndices = null;
    this.indexBuffer = null;
    this.lightMetaById.clear();
    this.sharedLightAlias.clear();
    this._sharedLightGroups.clear();
    this.sectorBounds = [];
    this.lastVisKey = "";
    this._lastCullBox = null;
    this._lastIllumTick = -1;
    this._lastColorTick = -1;
    this._lastIllumShader = null;
    this._lastColorShader = null;
    this.totalLights = 0;
    this.totalVertices = 0;
    this.visibleIndexCount = 0;
    this.activeLightsCount = 0;
    this.useDepthTexture = false;
  }
}

