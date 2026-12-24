import { MODULE_ID } from "./utils.mjs";

/**
 * Unified Spatial Codec for Boundless (`boundless-pyramid-v1`).
 * Single source of truth for Wall, AmbientLight, AmbientSound, and Tile
 * serialization, deserialization, edit resolution, AABB sector indexing,
 * and Foundry v14 document pruning/edit clearing.
 */

export function toPlainEditRecord(input) {
  if (!input) return null;
  if (input instanceof Map) {
    const out = {};
    for (const [k, v] of input.entries()) out[k] = v;
    return out;
  }
  if (typeof input === "object") return input;
  return null;
}

export function normalizeColorCss(rawColor) {
  if (rawColor === undefined || rawColor === null || rawColor === "") return null;
  try {
    if (globalThis.foundry?.utils?.Color?.from) {
      const c = foundry.utils.Color.from(rawColor);
      return c?.valid ? c.css : null;
    }
  } catch {}
  if (typeof rawColor === "number" && Number.isFinite(rawColor)) {
    return `#${(rawColor & 0xffffff).toString(16).padStart(6, "0")}`;
  }
  const s = String(rawColor).trim();
  return s || null;
}

export function extractThirdPartyFlags(doc) {
  const raw = doc?.flags;
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  let hasAny = false;
  for (const [ns, val] of Object.entries(raw)) {
    if (ns === MODULE_ID || val === undefined || val === null) continue;
    if (typeof val === "object" && !Array.isArray(val) && Object.keys(val).length === 0) continue;
    try {
      out[ns] = structuredClone(val);
      hasAny = true;
    } catch {
      try {
        out[ns] = JSON.parse(JSON.stringify(val));
        hasAny = true;
      } catch {}
    }
  }
  return hasAny ? out : null;
}

export function resolveOccModesArray(modeSpec) {
  const occConst = globalThis.CONST?.OCCLUSION_MODES || {};
  const valid = new Set(Object.values(occConst).filter(v => typeof v === "number" && v > 0));
  if (Array.isArray(modeSpec) || modeSpec instanceof Set) {
    const out = new Set();
    for (const m of modeSpec) {
      if (typeof m === "string" && m in occConst && valid.has(occConst[m])) out.add(occConst[m]);
      else if (typeof m === "number" && (valid.size ? valid.has(m) : m > 0)) out.add(m);
    }
    return Array.from(out);
  }
  if (typeof modeSpec === "number" && modeSpec > 0) {
    if (!valid.size) return [modeSpec];
    const out = [];
    for (const bit of valid) {
      if ((modeSpec & bit) === bit) out.push(bit);
    }
    return out;
  }
  if (typeof modeSpec === "string" && modeSpec in occConst && valid.has(occConst[modeSpec])) {
    return [occConst[modeSpec]];
  }
  return [];
}

// ============================================================================
// Rotated Tile AABB & Sector Indexing
// ============================================================================

export function computeTileRotatedAABB(tileSpec) {
  const rot = tileSpec.rot || 0;
  const rawAx = tileSpec.anchorX != null ? tileSpec.anchorX : 0.5;
  const rawAy = tileSpec.anchorY != null ? tileSpec.anchorY : 0.5;
  const sxVal = (Number.isFinite(tileSpec.scaleX) && tileSpec.scaleX !== 0) ? tileSpec.scaleX : 1;
  const syVal = (Number.isFinite(tileSpec.scaleY) && tileSpec.scaleY !== 0) ? tileSpec.scaleY : 1;
  const effAx = sxVal < 0 ? (1 - rawAx) : rawAx;
  const effAy = syVal < 0 ? (1 - rawAy) : rawAy;
  const effW = Math.abs(tileSpec.w || 0) * Math.abs(sxVal);
  const effH = Math.abs(tileSpec.h || 0) * Math.abs(syVal);
  const pivX = tileSpec.anchorX == null ? (tileSpec.x + (tileSpec.w || 0) * 0.5) : tileSpec.x;
  const pivY = tileSpec.anchorY == null ? (tileSpec.y + (tileSpec.h || 0) * 0.5) : tileSpec.y;
  const rad = (rot * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = (0.5 - effAx) * effW;
  const dy = (0.5 - effAy) * effH;
  const cx = pivX + (cos * dx - sin * dy);
  const cy = pivY + (sin * dx + cos * dy);
  const rx = (effW * Math.abs(cos) + effH * Math.abs(sin)) * 0.5;
  const ry = (effW * Math.abs(sin) + effH * Math.abs(cos)) * 0.5;
  return {
    cx,
    cy,
    minX: cx - rx,
    maxX: cx + rx,
    minY: cy - ry,
    maxY: cy + ry
  };
}

export function indexTileIntoSectors(tileSpec, tid, ensureSec, simGrid, simSectorPx) {
  const { minX, maxX, minY, maxY } = computeTileRotatedAABB(tileSpec);
  const sx0 = Math.max(0, Math.min(simGrid - 1, Math.floor(minX / simSectorPx)));
  const sy0 = Math.max(0, Math.min(simGrid - 1, Math.floor(minY / simSectorPx)));
  const sx1 = Math.max(0, Math.min(simGrid - 1, Math.floor(maxX / simSectorPx)));
  const sy1 = Math.max(0, Math.min(simGrid - 1, Math.floor(maxY / simSectorPx)));
  for (let sy = sy0; sy <= sy1; sy++) {
    for (let sx = sx0; sx <= sx1; sx++) {
      ensureSec(sx, sy).t.push(tid);
    }
  }
}

// ============================================================================
// Wall Serialization & Deserialization
// ============================================================================

export function serializeWallDoc(w, { isMultiLevel = false } = {}) {
  const [x1, y1, x2, y2] = w.c;
  const flags = extractThirdPartyFlags(w);
  const threshold = (w.threshold && (w.threshold.light || w.threshold.sight || w.threshold.sound))
    ? {
        light: w.threshold.light ?? null,
        sight: w.threshold.sight ?? null,
        sound: w.threshold.sound ?? null,
        attenuation: Boolean(w.threshold.attenuation)
      }
    : null;
  const animation = (w.animation?.type && w.animation?.texture)
    ? {
        type: w.animation.type,
        texture: w.animation.texture,
        flip: Boolean(w.animation.flip),
        double: Boolean(w.animation.double),
        direction: w.animation.direction ?? 1,
        duration: w.animation.duration ?? 750,
        strength: w.animation.strength ?? 1
      }
    : null;
  return {
    c: [x1, y1, x2, y2],
    move: w.move ?? 20,
    sight: w.sight ?? 20,
    light: w.light ?? 20,
    sound: w.sound ?? 20,
    dir: w.dir || 0,
    door: w.door || 0,
    ds: w.ds || 0,
    doorSound: w.doorSound || "",
    threshold,
    animation,
    gid: (isMultiLevel && w.id) ? w.id : undefined,
    flags: flags || undefined
  };
}

function normalizePersistedDoorState(raw) {
  if (typeof raw === "boolean") return raw ? 1 : 0;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  return undefined;
}

export function resolveWallItem(sk, kind, idx, raw, wallEditsObj, doorStatesObj, levelId) {
  const wKey = `${sk}:${kind}:${idx}`;
  const rawExtra = kind === "d"
    ? (raw?.[6] && typeof raw[6] === "object" ? raw[6] : null)
    : (raw?.[9] && typeof raw[9] === "object" ? raw[9] : null);
  const rawGid = rawExtra?.gid || undefined;
  let seg = null;
  if (wallEditsObj && Object.prototype.hasOwnProperty.call(wallEditsObj, wKey)) {
    const ov = wallEditsObj[wKey];
    if (ov === null) return null;
    seg = {
      c: Array.isArray(ov.c) ? ov.c.slice(0, 4) : [0, 0, 0, 0],
      move: ov.move ?? 20,
      sight: ov.sight ?? 20,
      light: ov.light ?? 20,
      sound: ov.sound ?? 20,
      dir: ov.dir || 0,
      door: ov.door || 0,
      ds: ov.door ? (ov.ds || 0) : 0,
      doorSound: ov.doorSound || "",
      threshold: ov.threshold || null,
      animation: (ov.animation?.type && ov.animation?.texture) ? ov.animation : null,
      gid: ov.gid || rawGid,
      flags: ov.flags || undefined
    };
  } else if (kind === "d") {
    const [x1, y1, x2, y2, door, ds, extra] = raw;
    const ex = extra && typeof extra === "object" ? extra : null;
    seg = {
      c: [x1, y1, x2, y2],
      move: ex?.move ?? 20,
      sight: ex?.sight ?? 20,
      light: ex?.light ?? 20,
      sound: ex?.sound ?? 20,
      dir: ex?.dir || 0,
      door: door || 1,
      ds: ds || 0,
      doorSound: ex?.doorSound || "",
      threshold: ex?.threshold || null,
      animation: (ex?.animation?.type && ex?.animation?.texture) ? ex.animation : null,
      gid: ex?.gid || undefined,
      flags: ex?.flags || undefined
    };
  } else {
    const [x1, y1, x2, y2, move, sight, light, sound, dir, extra] = raw;
    const ex = extra && typeof extra === "object" ? extra : null;
    seg = {
      c: [x1, y1, x2, y2],
      move: move ?? 20,
      sight: sight ?? 20,
      light: light ?? 20,
      sound: sound ?? 20,
      dir: dir || 0,
      door: 0,
      ds: 0,
      doorSound: "",
      threshold: ex?.threshold || null,
      animation: null,
      gid: ex?.gid || undefined,
      flags: ex?.flags || undefined
    };
  }

  if (seg.door > 0 && doorStatesObj) {
    const dKeyFull = kind === "d" ? `${levelId}::${sk}_${idx}` : `${levelId}::${sk}_w${idx}`;
    const legacyDKey = `${levelId}:${sk}:${kind === "w" ? "w:" : ""}${idx}`;
    const dKeyShort = kind === "d" ? `${sk}_${idx}` : `${sk}_w${idx}`;
    let rawLive;
    const hasOwn = Object.prototype.hasOwnProperty;
    if (hasOwn.call(doorStatesObj, dKeyFull)) rawLive = doorStatesObj[dKeyFull];
    else if (hasOwn.call(doorStatesObj, legacyDKey)) rawLive = doorStatesObj[legacyDKey];
    else if (hasOwn.call(doorStatesObj, dKeyShort)) rawLive = doorStatesObj[dKeyShort];
    const liveDs = normalizePersistedDoorState(rawLive);
    if (liveDs !== undefined) seg.ds = liveDs;
  }
  return seg;
}

export function encodeWallToSector(seg) {
  const [x1, y1, x2, y2] = seg.c;
  if (seg.door > 0) {
    const extra = {};
    if (seg.move !== undefined && seg.move !== 20) extra.move = seg.move;
    if (seg.sight !== undefined && seg.sight !== 20) extra.sight = seg.sight;
    if (seg.light !== undefined && seg.light !== 20) extra.light = seg.light;
    if (seg.sound !== undefined && seg.sound !== 20) extra.sound = seg.sound;
    if (seg.dir) extra.dir = seg.dir;
    if (seg.doorSound) extra.doorSound = seg.doorSound;
    if (seg.animation?.type && seg.animation?.texture) extra.animation = { ...seg.animation };
    if (seg.threshold && (seg.threshold.light || seg.threshold.sight || seg.threshold.sound)) {
      extra.threshold = {
        light: seg.threshold.light ?? null,
        sight: seg.threshold.sight ?? null,
        sound: seg.threshold.sound ?? null,
        attenuation: Boolean(seg.threshold.attenuation)
      };
    }
    if (seg.gid) extra.gid = seg.gid;
    if (seg.flags && Object.keys(seg.flags).length) extra.flags = seg.flags;
    const tuple = [x1, y1, x2, y2, seg.door, seg.ds || 0];
    if (Object.keys(extra).length) tuple.push(extra);
    return { kind: "d", tuple };
  }
  const tuple = [x1, y1, x2, y2, seg.move ?? 20, seg.sight ?? 20, seg.light ?? 20, seg.sound ?? 20, seg.dir || 0];
  const extra = {};
  if (seg.threshold && (seg.threshold.light || seg.threshold.sight || seg.threshold.sound)) {
    extra.threshold = {
      light: seg.threshold.light ?? null,
      sight: seg.threshold.sight ?? null,
      sound: seg.threshold.sound ?? null,
      attenuation: Boolean(seg.threshold.attenuation)
    };
  }
  if (seg.gid) extra.gid = seg.gid;
  if (seg.flags && Object.keys(seg.flags).length) extra.flags = seg.flags;
  if (Object.keys(extra).length) tuple.push(extra);
  return { kind: "w", tuple };
}

export function virtualWallToDocData(seg, levelId) {
  const data = {
    c: seg.c.slice(0, 4),
    move: seg.move ?? 20,
    sight: seg.sight ?? 20,
    light: seg.light ?? 20,
    sound: seg.sound ?? 20,
    dir: seg.dir || 0,
    door: seg.door || 0,
    ds: seg.ds || 0,
    doorSound: seg.doorSound || "",
    levels: [levelId]
  };
  if (seg.threshold && (seg.threshold.light || seg.threshold.sight || seg.threshold.sound)) {
    data.threshold = {
      light: seg.threshold.light ?? null,
      sight: seg.threshold.sight ?? null,
      sound: seg.threshold.sound ?? null,
      attenuation: Boolean(seg.threshold.attenuation)
    };
  }
  if (seg.animation?.type && seg.animation?.texture) {
    data.animation = { ...seg.animation };
  }
  if (seg.flags && Object.keys(seg.flags).length) {
    data.flags = seg.flags;
  }
  return data;
}

// ============================================================================
// AmbientLight Serialization & Deserialization
// ============================================================================

export function serializeLightDoc(doc, { isMultiLevel = false, defaultElev = 0 } = {}) {
  const cfg = doc.config || {};
  const anim = cfg.animation || {};
  const flags = extractThirdPartyFlags(doc);
  const item = {
    x: doc.x,
    y: doc.y,
    dim: cfg.dim || 0,
    bright: cfg.bright || 0,
    color: normalizeColorCss(cfg.color),
    alpha: cfg.alpha ?? 0.5,
    anim: anim.type || "",
    elevation: Number.isFinite(doc.elevation) ? doc.elevation : defaultElev,
    hidden: Boolean(doc.hidden),
    walls: doc.walls !== false,
    angle: cfg.angle ?? 360,
    rotation: doc.rotation || 0,
    darkMin: cfg.darkness?.min ?? 0,
    darkMax: cfg.darkness?.max ?? 1,
    speed: Number.isFinite(anim.speed) ? anim.speed : 3,
    intensity: Number.isFinite(anim.intensity) ? anim.intensity : 3,
    reverse: Boolean(anim.reverse),
    coloration: (cfg.coloration !== undefined && cfg.coloration !== null && Number.isFinite(Number(cfg.coloration)))
      ? Number(cfg.coloration)
      : null,
    attenuation: Number.isFinite(cfg.attenuation) ? cfg.attenuation : 0.5,
    luminosity: Number.isFinite(cfg.luminosity) ? cfg.luminosity : 0.5,
    shadows: Number.isFinite(cfg.shadows) ? cfg.shadows : 0,
    contrast: Number.isFinite(cfg.contrast) ? cfg.contrast : 0,
    saturation: Number.isFinite(cfg.saturation) ? cfg.saturation : 0,
    gid: (isMultiLevel && doc.id) ? doc.id : undefined,
    flags: flags || undefined
  };
  return item;
}

export function resolveLightItem(sk, idx, raw, lightEditsObj, defaultElev) {
  const lKey = `${sk}:l:${idx}`;
  const rawEx = (raw?.[8] && typeof raw[8] === "object") ? raw[8] : null;
  if (lightEditsObj && Object.prototype.hasOwnProperty.call(lightEditsObj, lKey)) {
    const ov = lightEditsObj[lKey];
    if (ov === null) return null;
    return {
      x: ov.x,
      y: ov.y,
      dim: ov.dim || 0,
      bright: ov.bright || 0,
      color: ov.color ?? null,
      alpha: ov.alpha ?? 0.5,
      anim: ov.anim || "",
      elevation: Number.isFinite(ov.elevation) ? ov.elevation : defaultElev,
      hidden: Boolean(ov.hidden),
      walls: ov.walls !== false,
      angle: ov.angle ?? 360,
      rotation: ov.rotation || 0,
      darkMin: ov.darkMin ?? 0,
      darkMax: ov.darkMax ?? 1,
      speed: Number.isFinite(ov.speed) ? ov.speed : 3,
      intensity: Number.isFinite(ov.intensity) ? ov.intensity : 3,
      reverse: Boolean(ov.reverse),
      coloration: (ov.coloration !== undefined && ov.coloration !== null && Number.isFinite(Number(ov.coloration)))
        ? Number(ov.coloration)
        : null,
      attenuation: Number.isFinite(ov.attenuation) ? ov.attenuation : 0.5,
      luminosity: Number.isFinite(ov.luminosity) ? ov.luminosity : 0.5,
      shadows: Number.isFinite(ov.shadows) ? ov.shadows : 0,
      contrast: Number.isFinite(ov.contrast) ? ov.contrast : 0,
      saturation: Number.isFinite(ov.saturation) ? ov.saturation : 0,
      gid: ov.gid || rawEx?.gid || undefined,
      flags: ov.flags || undefined
    };
  }
  const [x, y, dim, bright, color, alpha, anim, customElev, extra] = raw;
  const ex = extra && typeof extra === "object" ? extra : null;
  return {
    x,
    y,
    dim: dim || 0,
    bright: bright || 0,
    color: color ?? null,
    alpha: alpha ?? 0.5,
    anim: anim || "",
    elevation: Number.isFinite(customElev) ? customElev : defaultElev,
    hidden: Boolean(ex?.hidden),
    walls: ex?.walls !== false,
    angle: ex?.angle ?? 360,
    rotation: ex?.rotation || 0,
    darkMin: ex?.darkMin ?? 0,
    darkMax: ex?.darkMax ?? 1,
    speed: Number.isFinite(ex?.speed) ? ex.speed : 3,
    intensity: Number.isFinite(ex?.intensity) ? ex.intensity : 3,
    reverse: Boolean(ex?.reverse),
    coloration: (ex?.coloration !== undefined && ex?.coloration !== null && Number.isFinite(Number(ex.coloration)))
      ? Number(ex.coloration)
      : null,
    attenuation: Number.isFinite(ex?.attenuation) ? ex.attenuation : 0.5,
    luminosity: Number.isFinite(ex?.luminosity) ? ex.luminosity : 0.5,
    shadows: Number.isFinite(ex?.shadows) ? ex.shadows : 0,
    contrast: Number.isFinite(ex?.contrast) ? ex.contrast : 0,
    saturation: Number.isFinite(ex?.saturation) ? ex.saturation : 0,
    gid: ex?.gid || undefined,
    flags: ex?.flags || undefined
  };
}

export function encodeLightTuple(item) {
  const extra = {};
  if (item.hidden) extra.hidden = true;
  if (item.walls === false) extra.walls = false;
  if ((item.angle ?? 360) < 360) {
    extra.angle = item.angle;
    if (item.rotation) extra.rotation = item.rotation;
  }
  if ((item.darkMin ?? 0) > 0) extra.darkMin = item.darkMin;
  if ((item.darkMax ?? 1) < 1) extra.darkMax = item.darkMax;
  if (Number.isFinite(item.speed) && item.speed !== 3) extra.speed = item.speed;
  if (Number.isFinite(item.intensity) && item.intensity !== 3) extra.intensity = item.intensity;
  if (item.reverse) extra.reverse = true;
  if (item.coloration !== null && item.coloration !== undefined && Number.isFinite(item.coloration)) {
    extra.coloration = item.coloration;
  }
  if (Number.isFinite(item.attenuation) && item.attenuation !== 0.5) extra.attenuation = item.attenuation;
  if (Number.isFinite(item.luminosity) && item.luminosity !== 0.5) extra.luminosity = item.luminosity;
  if (Number.isFinite(item.shadows) && item.shadows !== 0) extra.shadows = item.shadows;
  if (Number.isFinite(item.contrast) && item.contrast !== 0) extra.contrast = item.contrast;
  if (Number.isFinite(item.saturation) && item.saturation !== 0) extra.saturation = item.saturation;
  if (item.gid) extra.gid = item.gid;
  if (item.flags && Object.keys(item.flags).length) extra.flags = item.flags;
  const tuple = [
    item.x,
    item.y,
    item.dim || 0,
    item.bright || 0,
    item.color ?? null,
    item.alpha ?? 0.5,
    item.anim || "",
    item.elevation
  ];
  if (Object.keys(extra).length) tuple.push(extra);
  return tuple;
}

export function virtualLightToDocData(item, levelId, { includeDefaults = false } = {}) {
  const config = {
    dim: item.dim || 0,
    bright: item.bright || 0,
    angle: item.angle ?? 360,
    color: item.color || null,
    alpha: item.alpha ?? 0.5,
    attenuation: item.attenuation ?? 0.5,
    luminosity: item.luminosity ?? 0.5,
    darkness: { min: item.darkMin ?? 0, max: item.darkMax ?? 1 },
    animation: {
      type: item.anim || null,
      speed: item.speed ?? 3,
      intensity: item.intensity ?? 3,
      ...(item.reverse ? { reverse: true } : (includeDefaults ? { reverse: false } : {}))
    }
  };
  config.coloration = (item.coloration !== null && item.coloration !== undefined && Number.isFinite(item.coloration))
    ? item.coloration
    : null;
  if (includeDefaults || (Number.isFinite(item.shadows) && item.shadows !== 0)) config.shadows = Number.isFinite(item.shadows) ? item.shadows : 0;
  if (includeDefaults || (Number.isFinite(item.contrast) && item.contrast !== 0)) config.contrast = Number.isFinite(item.contrast) ? item.contrast : 0;
  if (includeDefaults || (Number.isFinite(item.saturation) && item.saturation !== 0)) config.saturation = Number.isFinite(item.saturation) ? item.saturation : 0;
  const data = {
    x: item.x,
    y: item.y,
    elevation: item.elevation,
    rotation: item.rotation || 0,
    hidden: Boolean(item.hidden),
    walls: item.walls !== false,
    levels: [levelId],
    config
  };
  if (item.flags && Object.keys(item.flags).length) data.flags = item.flags;
  return data;
}

// ============================================================================
// AmbientSound Serialization & Deserialization
// ============================================================================

export function serializeSoundDoc(snd, { isMultiLevel = false, defaultElev = 0 } = {}) {
  const flags = extractThirdPartyFlags(snd);
  const effects = (snd.effects && typeof snd.effects === "object")
    ? {
        ...(snd.effects.base?.type ? { base: { type: snd.effects.base.type, intensity: snd.effects.base.intensity ?? 5 } } : {}),
        ...(snd.effects.muffled?.type ? { muffled: { type: snd.effects.muffled.type, intensity: snd.effects.muffled.intensity ?? 5 } } : {})
      }
    : null;
  const hasEffects = Boolean(effects && Object.keys(effects).length);
  return {
    x: snd.x,
    y: snd.y,
    radius: Number.isFinite(snd.radius) ? snd.radius : 20,
    path: snd.path || "",
    volume: snd.volume ?? 0.6,
    walls: snd.walls !== false,
    easing: snd.easing !== false,
    repeat: snd.repeat !== false,
    darkMin: snd.darkness?.min ?? 0,
    darkMax: snd.darkness?.max ?? 1,
    elevation: Number.isFinite(snd.elevation) ? snd.elevation : defaultElev,
    hidden: Boolean(snd.hidden),
    effects: hasEffects ? effects : undefined,
    gid: (isMultiLevel && snd.id) ? snd.id : undefined,
    flags: flags || undefined
  };
}

export function resolveSoundItem(sk, idx, raw, soundEditsObj, defaultElev) {
  const sKey = `${sk}:s:${idx}`;
  const rawEx = (raw?.[10] && typeof raw[10] === "object") ? raw[10] : null;
  if (soundEditsObj && Object.prototype.hasOwnProperty.call(soundEditsObj, sKey)) {
    const ov = soundEditsObj[sKey];
    if (ov === null) return null;
    return {
      x: ov.x,
      y: ov.y,
      radius: ov.radius ?? 20,
      path: ov.path || "",
      volume: ov.volume ?? 0.6,
      walls: ov.walls !== false,
      easing: ov.easing !== false,
      repeat: ov.repeat !== false,
      darkMin: ov.darkMin ?? 0,
      darkMax: ov.darkMax ?? 1,
      elevation: Number.isFinite(ov.elevation) ? ov.elevation : defaultElev,
      hidden: Boolean(ov.hidden),
      effects: ov.effects || undefined,
      gid: ov.gid || rawEx?.gid || undefined,
      flags: ov.flags || undefined
    };
  }
  const [x, y, radius, path, volume, walls, easing, darkMin, darkMax, customElev, extra] = raw;
  const ex = extra && typeof extra === "object" ? extra : null;
  return {
    x,
    y,
    radius: Number.isFinite(radius) ? radius : 20,
    path: path || "",
    volume: volume ?? 0.6,
    walls: walls !== false,
    easing: easing !== false,
    repeat: ex?.repeat !== false,
    darkMin: darkMin ?? 0,
    darkMax: darkMax ?? 1,
    elevation: Number.isFinite(customElev) ? customElev : defaultElev,
    hidden: Boolean(ex?.hidden),
    effects: ex?.effects || undefined,
    gid: ex?.gid || undefined,
    flags: ex?.flags || undefined
  };
}

export function encodeSoundTuple(item) {
  const row = [
    item.x,
    item.y,
    Number.isFinite(item.radius) ? item.radius : 20,
    item.path || "",
    item.volume ?? 0.6,
    item.walls !== false,
    item.easing !== false,
    item.darkMin ?? 0,
    item.darkMax ?? 1,
    item.elevation
  ];
  const extra = {};
  if (item.hidden) extra.hidden = true;
  if (item.repeat === false) extra.repeat = false;
  if (item.effects && Object.keys(item.effects).length) extra.effects = item.effects;
  if (item.gid) extra.gid = item.gid;
  if (item.flags && Object.keys(item.flags).length) extra.flags = item.flags;
  if (Object.keys(extra).length) row.push(extra);
  return row;
}

export function virtualSoundToDocData(item, levelId, { includeDefaults = false } = {}) {
  const data = {
    x: item.x,
    y: item.y,
    elevation: item.elevation,
    radius: Number.isFinite(item.radius) ? item.radius : 20,
    path: item.path || "",
    volume: item.volume ?? 0.6,
    walls: item.walls !== false,
    easing: item.easing !== false,
    hidden: Boolean(item.hidden),
    darkness: { min: item.darkMin ?? 0, max: item.darkMax ?? 1 },
    levels: [levelId]
  };
  if (includeDefaults || item.repeat === false) data.repeat = item.repeat !== false;
  if (item.effects && Object.keys(item.effects).length) {
    data.effects = item.effects;
  } else if (includeDefaults) {
    data.effects = { base: { type: null, intensity: 5 }, muffled: { type: null, intensity: 5 } };
  }
  if (item.flags && Object.keys(item.flags).length) data.flags = item.flags;
  return data;
}

// ============================================================================
// Tile Serialization & Deserialization
// ============================================================================

export function serializeTileDoc(t, { isMultiLevel = false, defaultElev = 0 } = {}) {
  const occModes = Array.from(t.occlusion?.modes || []);
  const ax = Number.isFinite(t.texture?.anchorX) ? t.texture.anchorX : 0.5;
  const ay = Number.isFinite(t.texture?.anchorY) ? t.texture.anchorY : 0.5;
  const tileSpec = {
    src: t.texture?.src || "",
    x: t.x,
    y: t.y,
    w: t.width,
    h: t.height,
    anchorX: ax,
    anchorY: ay,
    rot: t.rotation || 0,
    elevation: Number.isFinite(t.elevation) ? t.elevation : defaultElev,
    sort: t.sort || 0,
    alpha: t.alpha ?? 1,
    hidden: Boolean(t.hidden),
    tint: normalizeColorCss(t.texture?.tint),
    alphaThreshold: t.texture?.alphaThreshold ?? 0.75,
    occlusionMode: occModes.length ? occModes : (globalThis.CONST?.OCCLUSION_MODES?.NONE ?? 0),
    occludedAlpha: t.occlusion?.alpha ?? 0.2,
    restrictsLight: Boolean(t.restrictions?.light),
    restrictsWeather: Boolean(t.restrictions?.weather)
  };
  if (Number.isFinite(t.texture?.scaleX) && t.texture.scaleX !== 1) tileSpec.scaleX = t.texture.scaleX;
  if (Number.isFinite(t.texture?.scaleY) && t.texture.scaleY !== 1) tileSpec.scaleY = t.texture.scaleY;
  if (Number.isFinite(t.texture?.offsetX) && t.texture.offsetX !== 0) tileSpec.offsetX = t.texture.offsetX;
  if (Number.isFinite(t.texture?.offsetY) && t.texture.offsetY !== 0) tileSpec.offsetY = t.texture.offsetY;
  if (t.texture?.fit && t.texture.fit !== "fill") tileSpec.fit = t.texture.fit;
  if (isMultiLevel && t.id) tileSpec.gid = t.id;
  const flags = extractThirdPartyFlags(t);
  if (flags) tileSpec.flags = flags;
  return tileSpec;
}

export function resolveTileItem(tid, raw, tileEditsObj, defaultElev) {
  const tKey = `t:${tid}`;
  if (tileEditsObj && Object.prototype.hasOwnProperty.call(tileEditsObj, tKey)) {
    const ov = tileEditsObj[tKey];
    if (ov === null) return null;
    const preserved = {};
    if (raw && typeof raw === "object") {
      for (const k of ["minZ", "maxZ", "sortLayer", "hoverFade", "surfaceMode", "walkable", "gid"]) {
        if (raw[k] !== undefined) preserved[k] = raw[k];
      }
    }
    return { ...preserved, ...ov, elevation: Number.isFinite(ov.elevation) ? ov.elevation : defaultElev };
  }
  if (!raw || typeof raw !== "object") return null;
  return { ...raw, elevation: Number.isFinite(raw.elevation) ? raw.elevation : defaultElev };
}

export function virtualTileToDocData(item, levelId, { includeDefaults = false } = {}) {
  const ax = item.anchorX != null ? item.anchorX : 0.5;
  const ay = item.anchorY != null ? item.anchorY : 0.5;
  const docX = item.anchorX == null ? (item.x + item.w * 0.5) : item.x;
  const docY = item.anchorY == null ? (item.y + item.h * 0.5) : item.y;
  const texture = {
    src: item.src,
    tint: (item.tint !== undefined && item.tint !== null && item.tint !== "") ? item.tint : "#ffffff",
    alphaThreshold: item.alphaThreshold ?? 0.75,
    anchorX: ax,
    anchorY: ay,
    scaleX: item.scaleX ?? 1,
    scaleY: item.scaleY ?? 1,
    fit: item.fit ?? "fill"
  };
  if (includeDefaults || (Number.isFinite(item.offsetX) && item.offsetX !== 0)) texture.offsetX = Number.isFinite(item.offsetX) ? item.offsetX : 0;
  if (includeDefaults || (Number.isFinite(item.offsetY) && item.offsetY !== 0)) texture.offsetY = Number.isFinite(item.offsetY) ? item.offsetY : 0;
  const data = {
    x: docX,
    y: docY,
    width: item.w,
    height: item.h,
    rotation: item.rot || 0,
    elevation: item.elevation,
    sort: item.sort || 0,
    alpha: item.alpha ?? 1,
    hidden: Boolean(item.hidden),
    levels: [levelId],
    texture,
    occlusion: {
      modes: resolveOccModesArray(item.occlusionMode),
      alpha: item.occludedAlpha ?? 0.2
    },
    restrictions: {
      light: Boolean(item.restrictsLight),
      weather: Boolean(item.restrictsWeather)
    }
  };
  if (item.flags && Object.keys(item.flags).length) data.flags = item.flags;
  return data;
}

// ============================================================================
// Shared Scene Pruning & Flag Clearing Helpers
// ============================================================================

function isMissingDocumentError(err) {
  const msg = String(err?.message ?? err ?? "");
  return /does not exist|not found/i.test(msg);
}

function extractMissingDocId(err) {
  const msg = String(err?.message ?? err ?? "");
  const m = msg.match(/["'`]([A-Za-z0-9_-]{8,32})["'`]\s+does not exist/i);
  return m ? m[1] : null;
}

async function deleteEmbeddedResilient(scene, docName, rawIds) {
  const collection = scene.getEmbeddedCollection?.(docName);
  const dropped = new Set();
  const filterLive = (ids) => ids.filter((id) => {
    if (dropped.has(id)) return false;
    if (!collection) return true;
    return typeof collection.has === "function" ? collection.has(id) : Boolean(collection.get?.(id));
  });

  let pending = filterLive(rawIds);
  for (let attempt = 0; attempt < 4 && pending.length > 0; attempt++) {
    try {
      await scene.deleteEmbeddedDocuments(docName, pending);
      return;
    } catch (err) {
      if (!isMissingDocumentError(err)) throw err;
      const missingId = extractMissingDocId(err);
      if (missingId) dropped.add(missingId);
      // Allow any in-flight cascade delete socket broadcast (e.g. Token Attacher / Mass Edit) to settle.
      await new Promise((r) => setTimeout(r, 60));
      const next = filterLive(pending);
      if (next.length === pending.length && !missingId) {
        // Fallback: delete individually so a single already-gone ID never aborts the rest of the bake.
        for (const id of next) {
          if (!filterLive([id]).length) continue;
          try {
            await scene.deleteEmbeddedDocuments(docName, [id]);
          } catch (singleErr) {
            if (!isMissingDocumentError(singleErr)) throw singleErr;
          }
        }
        return;
      }
      pending = next;
    }
  }
  // Final individual fallback if multiple distinct IDs raced across 4 retries
  for (const id of filterLive(pending)) {
    try {
      await scene.deleteEmbeddedDocuments(docName, [id]);
    } catch (singleErr) {
      if (!isMissingDocumentError(singleErr)) throw singleErr;
    }
  }
}

export async function pruneOrDeleteLevelDocs(scene, docName, rawIds, {
  isPartial = false,
  bakedLevelIdSet = null,
  unbakedLevelIds = []
} = {}) {
  const unique = Array.from(new Set(rawIds));
  if (!unique.length) return;
  const collection = scene.getEmbeddedCollection?.(docName);
  const existing = collection
    ? unique.filter(id => (typeof collection.has === "function" ? collection.has(id) : Boolean(collection.get?.(id))))
    : unique;
  if (!existing.length) return;
  if (!isPartial) {
    await deleteEmbeddedResilient(scene, docName, existing);
    return;
  }
  const toDelete = [];
  const toUpdate = [];
  for (const id of existing) {
    const doc = collection?.get?.(id);
    if (!doc) continue;
    const docLevels = doc.levels ? Array.from(doc.levels) : [];
    if (!docLevels.length) {
      if (unbakedLevelIds.length === 0) toDelete.push(id);
      else toUpdate.push({ _id: id, levels: unbakedLevelIds });
      continue;
    }
    const remaining = docLevels.filter(lid => !bakedLevelIdSet?.has(lid));
    if (remaining.length === 0) toDelete.push(id);
    else if (remaining.length < docLevels.length) toUpdate.push({ _id: id, levels: remaining });
  }
  if (toUpdate.length) {
    try {
      await scene.updateEmbeddedDocuments(docName, toUpdate);
    } catch (err) {
      if (!isMissingDocumentError(err)) throw err;
      await new Promise((r) => setTimeout(r, 60));
      const liveUpdates = collection
        ? toUpdate.filter(u => (typeof collection.has === "function" ? collection.has(u._id) : Boolean(collection.get?.(u._id))))
        : toUpdate;
      if (liveUpdates.length) await scene.updateEmbeddedDocuments(docName, liveUpdates);
    }
  }
  if (toDelete.length) await deleteEmbeddedResilient(scene, docName, toDelete);
}

export function buildLevelEditClearPatch(prevFlags, levelIds) {
  const patch = {};
  const idSet = new Set(levelIds);
  for (const mapKey of ["wallEdits", "lightEdits", "soundEdits", "tileEdits"]) {
    const m = prevFlags?.[mapKey];
    if (m && typeof m === "object") {
      for (const lid of idSet) {
        if (lid in m) patch[`flags.${MODULE_ID}.${mapKey}.-=${lid}`] = null;
      }
    }
  }
  const ds = prevFlags?.doorStates;
  if (ds && typeof ds === "object") {
    for (const dKey of Object.keys(ds)) {
      const sep = dKey.indexOf("::");
      const lid = sep > 0 ? dKey.slice(0, sep) : dKey.split(":")[0];
      if (lid && idSet.has(lid)) {
        patch[`flags.${MODULE_ID}.doorStates.-=${dKey}`] = null;
      }
    }
  }
  return patch;
}
