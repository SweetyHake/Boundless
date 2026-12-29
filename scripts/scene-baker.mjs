import { MODULE_ID, getLevelBaseElevation, resolveFoundryRoute } from "./utils.mjs";
import { computeLevelBakedPolys } from "./light-batch.mjs";
import {
  computeTileRotatedAABB,
  toPlainEditRecord,
  resolveWallItem,
  encodeWallToSector,
  resolveLightItem,
  encodeLightTuple,
  resolveSoundItem,
  encodeSoundTuple,
  resolveTileItem,
  indexTileIntoSectors,
  virtualWallToDocData,
  virtualLightToDocData,
  virtualSoundToDocData,
  virtualTileToDocData,
  pruneOrDeleteLevelDocs,
  buildLevelEditClearPatch
} from "./spatial-codec.mjs";

export {
  virtualWallToDocData,
  virtualLightToDocData,
  virtualSoundToDocData,
  virtualTileToDocData
};

function attachBakedPolysIfPossible(spec, scene, level) {
  if (!spec || !scene) return;
  try {
    const gridSize = Number(scene.grid?.size || canvas?.dimensions?.size || 100);
    const gridDist = Number(scene.grid?.distance || canvas?.dimensions?.distance || 5);
    const pxPerFt = gridDist > 0 ? (gridSize / gridDist) : 20;
    const bp = computeLevelBakedPolys(spec, pxPerFt, { level });
    if (bp) spec.bakedPolys = bp;
  } catch (err) {
    console.warn(`${MODULE_ID} | Could not precompute bakedPolys for level ${level?.id}:`, err);
  }
}

const TILE_PX = 1024;
const UPLOAD_CONCURRENCY = 4;
const DOC_CREATE_BATCH_SIZE = 250;
const UNBAKE_MAX_IMAGE_PX = 8192;
const VIDEO_EXT_RE = /\.(webm|mp4|m4v|ogv)([?#]|$)/i;

function suppressAutoMountForScene(controller, sceneId) {
  if (!controller || !sceneId) return;
  if (!controller._suppressAutoMountCounts) controller._suppressAutoMountCounts = new Map();
  controller._suppressAutoMountCounts.set(sceneId, (controller._suppressAutoMountCounts.get(sceneId) || 0) + 1);
}

function releaseAutoMountForScene(controller, sceneId) {
  const counts = controller?._suppressAutoMountCounts;
  if (!counts || !sceneId) return;
  const next = (counts.get(sceneId) || 0) - 1;
  if (next > 0) counts.set(sceneId, next);
  else counts.delete(sceneId);
}
const INTERACTIVE_TILE_FLAG_MODULES = [
  "multiface-tiles",
  "monks-active-tiles",
  "gridventory",
  "tagger",
  "levels",
  "token-attacher",
  "tile-scroll",
  "parallaxia",
  "baileywiki"
];

function isDefaultWhiteTint(raw) {
  if (raw === undefined || raw === null || raw === "") return true;
  if (typeof raw === "number") return raw === 0xffffff;
  const s = String(raw).trim().toLowerCase();
  return !s || s === "#ffffff" || s === "#fff" || s === "ffffff" || s === "white";
}

/**
 * Determine whether a Foundry v14 TileDocument is a static ground/floor visual
 * safe to rasterize into the level's WebP background pyramid without breaking
 * Y-sorting, occlusion, drop shadows, animations, or third-party interactive modules.
 */
export function isStaticBackgroundBakeableTile(tile, levelId, {
  baseElev = 0,
  isMultiLevelScene = false,
  sceneBounds = null
} = {}) {
  if (!tile || tile.hidden) return false;
  const src = tile.texture?.src;
  if (!src || isVideoPath(src)) return false;

  const w = Number(tile.width) || 0;
  const h = Number(tile.height) || 0;
  if (!(w > 0 && h > 0)) return false;

  const tileLevels = tile.levels ? Array.from(tile.levels) : [];
  if (tileLevels.length) {
    if (levelId && !tileLevels.includes(levelId)) return false;
    if (isMultiLevelScene && tileLevels.length > 1) return false;
  } else if (isMultiLevelScene) {
    return false;
  }

  const occModes = tile.occlusion?.modes ? Array.from(tile.occlusion.modes) : [];
  if (occModes.length > 0) return false;
  if (tile.restrictions?.light || tile.restrictions?.weather) return false;

  const elev = Number.isFinite(tile.elevation) ? tile.elevation : baseElev;
  if (elev > baseElev) return false;

  if (!isDefaultWhiteTint(tile.texture?.tint)) return false;

  const flags = tile.flags || {};
  const emp = flags["empyrea-api"];
  if (emp?.ySortTier || emp?.dropShadow) return false;
  if (flags["multi-token-edit"]?.links?.length) return false;
  for (const modId of INTERACTIVE_TILE_FLAG_MODULES) {
    if (flags[modId] && Object.keys(flags[modId]).length > 0) return false;
  }

  if (sceneBounds) {
    const scaleX = Number.isFinite(Number(tile.texture?.scaleX)) && Number(tile.texture?.scaleX) !== 0
      ? Number(tile.texture.scaleX)
      : 1;
    const scaleY = Number.isFinite(Number(tile.texture?.scaleY)) && Number(tile.texture?.scaleY) !== 0
      ? Number(tile.texture.scaleY)
      : 1;
    const ax = Number.isFinite(Number(tile.texture?.anchorX)) ? Number(tile.texture.anchorX) : 0.5;
    const ay = Number.isFinite(Number(tile.texture?.anchorY)) ? Number(tile.texture.anchorY) : 0.5;
    const aabb = computeTileRotatedAABB({
      x: Number(tile.x) || 0,
      y: Number(tile.y) || 0,
      w,
      h,
      anchorX: ax,
      anchorY: ay,
      scaleX,
      scaleY,
      rot: Number(tile.rotation) || 0
    });
    // Reject tiles extending into scene padding outside sceneBounds so sliceAndUploadPyramid never clips/loses them
    if (
      aabb.minX < sceneBounds.x - 1 ||
      aabb.maxX > sceneBounds.x + sceneBounds.w + 1 ||
      aabb.minY < sceneBounds.y - 1 ||
      aabb.maxY > sceneBounds.y + sceneBounds.h + 1
    ) {
      return false;
    }
  }

  return true;
}

function prepareBakeTileRenderEntry(tile, loaded, sceneBounds) {
  const tex = tile.texture || {};
  const w = Number(tile.width) || 0;
  const h = Number(tile.height) || 0;
  const fit = tex.fit || "fill";
  const fitted = computeFitDrawDimensions(fit, w, h, loaded.width, loaded.height);
  const scaleX = Number.isFinite(Number(tex.scaleX)) && Number(tex.scaleX) !== 0 ? Number(tex.scaleX) : 1;
  const scaleY = Number.isFinite(Number(tex.scaleY)) && Number(tex.scaleY) !== 0 ? Number(tex.scaleY) : 1;
  const ax = Number.isFinite(Number(tex.anchorX)) ? Number(tex.anchorX) : 0.5;
  const ay = Number.isFinite(Number(tex.anchorY)) ? Number(tex.anchorY) : 0.5;
  const offX = Number(tex.offsetX) || 0;
  const offY = Number(tex.offsetY) || 0;
  const rotRad = ((Number(tile.rotation) || 0) * Math.PI) / 180;
  const alpha = Number.isFinite(Number(tile.alpha)) ? Math.max(0, Math.min(1, Number(tile.alpha))) : 1;

  // Center/anchor in pyramid-local coordinates (where 0,0 is sceneBounds top-left)
  const cx = (Number(tile.x) || 0) - sceneBounds.x;
  const cy = (Number(tile.y) || 0) - sceneBounds.y;

  // Conservative AABB in pyramid-local coordinates for fast per-chunk overlap culling
  const localLeft = (-fitted.drawW * ax + offX) * scaleX;
  const localRight = (fitted.drawW * (1 - ax) + offX) * scaleX;
  const localTop = (-fitted.drawH * ay + offY) * scaleY;
  const localBottom = (fitted.drawH * (1 - ay) + offY) * scaleY;
  const rx0 = Math.min(localLeft, localRight);
  const rx1 = Math.max(localLeft, localRight);
  const ry0 = Math.min(localTop, localBottom);
  const ry1 = Math.max(localTop, localBottom);

  let minX, maxX, minY, maxY;
  if (!rotRad) {
    minX = cx + rx0;
    maxX = cx + rx1;
    minY = cy + ry0;
    maxY = cy + ry1;
  } else {
    const cos = Math.cos(rotRad);
    const sin = Math.sin(rotRad);
    const corners = [
      [rx0, ry0], [rx1, ry0], [rx0, ry1], [rx1, ry1]
    ];
    minX = Infinity; maxX = -Infinity; minY = Infinity; maxY = -Infinity;
    for (const [px, py] of corners) {
      const wx = cx + px * cos - py * sin;
      const wy = cy + px * sin + py * cos;
      if (wx < minX) minX = wx;
      if (wx > maxX) maxX = wx;
      if (wy < minY) minY = wy;
      if (wy > maxY) maxY = wy;
    }
  }

  const mipProxy = buildMipProxy(loaded.source, loaded.width, loaded.height, 2048);
  return {
    tile,
    loaded,
    mipProxy,
    cx,
    cy,
    drawW: fitted.drawW,
    drawH: fitted.drawH,
    ax,
    ay,
    offX,
    offY,
    scaleX,
    scaleY,
    rotRad,
    alpha,
    minX,
    maxX,
    minY,
    maxY
  };
}

function isVideoPath(src) {
  if (!src) return false;
  return VIDEO_EXT_RE.test(src) || Boolean(globalThis.foundry?.helpers?.media?.VideoHelper?.hasVideoExtension?.(src));
}

function encodePathSegments(rawPath) {
  return String(rawPath || "")
    .split("/")
    .map(seg => {
      if (!seg) return seg;
      try {
        return encodeURIComponent(decodeURIComponent(seg));
      } catch {
        return encodeURIComponent(seg);
      }
    })
    .join("/");
}

function getFilePickerImpl() {
  return foundry.applications?.apps?.FilePicker?.implementation
    ?? foundry.applications?.apps?.FilePicker
    ?? globalThis.FilePicker;
}

function slugifyPathPart(str, fallback = "scene") {
  const clean = String(str || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()
    .slice(0, 36);
  return clean || fallback;
}

export function buildDefaultBakeDir(scene) {
  const worldId = game.world?.id || "world";
  const slug = slugifyPathPart(scene?.name, "scene");
  const shortId = (scene?.id || "map").slice(0, 6).toLowerCase();
  return `worlds/${worldId}/boundless/${slug}_${shortId}`;
}

async function ensureDirectoryRecursive(targetDir) {
  const FP = getFilePickerImpl();
  if (!FP?.createDirectory) throw new Error("FilePicker.createDirectory is unavailable.");
  const parts = String(targetDir || "").replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    const encCur = encodePathSegments(cur);
    try {
      await FP.createDirectory("data", encCur);
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (!/exist|EEXIST|already/i.test(msg)) {
        // Double-check if directory is already browsable before throwing
        try {
          await FP.browse("data", encCur);
        } catch {
          throw err;
        }
      }
    }
  }
}

async function uploadFileSilent(targetDir, file) {
  const FP = getFilePickerImpl();
  if (!FP?.upload) throw new Error("FilePicker.upload is unavailable.");
  const encDir = encodePathSegments(targetDir);
  const res = await FP.upload("data", encDir, file, {}, { notify: false });
  if (!res || !res.path) {
    throw new Error(`Upload failed for ${targetDir}/${file?.name || "file"}`);
  }
  return res;
}

function createWorkCanvas(width, height, { willReadFrequently = false } = {}) {
  const ctxOpts = willReadFrequently ? { willReadFrequently: true } : undefined;
  if (typeof OffscreenCanvas !== "undefined") {
    const c = new OffscreenCanvas(width, height);
    const ctx = c.getContext("2d", ctxOpts);
    if (ctx) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
    }
    return { canvas: c, ctx, isOffscreen: true };
  }
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  const ctx = c.getContext("2d", ctxOpts);
  if (ctx) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
  }
  return { canvas: c, ctx, isOffscreen: false };
}

async function canvasToWebpBlob(work, quality) {
  if (work.isOffscreen && typeof work.canvas.convertToBlob === "function") {
    return work.canvas.convertToBlob({ type: "image/webp", quality });
  }
  return new Promise((resolve, reject) => {
    work.canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Canvas toBlob failed"))),
      "image/webp",
      quality
    );
  });
}

async function loadImageSource(src, signal = null, { fallbackW = 0, fallbackH = 0 } = {}) {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const resolvedSrc = resolveFoundryRoute(src);
  const lower = String(resolvedSrc || "").split(/[?#]/)[0].toLowerCase();
  const isSvg = lower.endsWith(".svg");
  if (!isSvg && typeof fetch === "function" && typeof createImageBitmap === "function") {
    try {
      const res = await fetch(resolvedSrc, signal ? { signal } : undefined);
      if (res.ok) {
        const blob = await res.blob();
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const bmp = await createImageBitmap(blob);
        if (signal?.aborted) {
          try { bmp.close(); } catch {}
          throw new DOMException("Aborted", "AbortError");
        }
        return { source: bmp, width: bmp.width, height: bmp.height, close: () => { try { bmp.close(); } catch {} } };
      }
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) throw new DOMException("Aborted", "AbortError");
    }
  }
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    const onAbort = () => {
      img.onload = null;
      img.onerror = null;
      try { img.src = ""; } catch {}
      reject(new DOMException("Aborted", "AbortError"));
    };
    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    img.onload = () => {
      cleanup();
      let w = img.naturalWidth || img.width || 0;
      let h = img.naturalHeight || img.height || 0;
      if (isSvg) {
        const natW = img.naturalWidth || 0;
        const natH = img.naturalHeight || 0;
        if (!w || !h) {
          w = fallbackW || 1024;
          h = fallbackH || 1024;
        } else if (fallbackW > 0 && fallbackH > 0 && (w < fallbackW || h < fallbackH)) {
          // Vector SVG with tiny viewBox (e.g. 100x100 on a 4000x4000 scene) should bake at scene resolution
          const scale = Math.max(fallbackW / w, fallbackH / h);
          w = Math.round(w * scale);
          h = Math.round(h * scale);
        }
        // Rasterize upscaled SVG onto a work canvas because 9-arg drawImage indexes source rect in naturalWidth x naturalHeight
        if (w !== natW || h !== natH) {
          try {
            const clampScale = Math.min(1, 16384 / Math.max(1, w, h));
            const safeW = Math.max(1, Math.round(w * clampScale));
            const safeH = Math.max(1, Math.round(h * clampScale));
            const rast = createWorkCanvas(safeW, safeH);
            rast.ctx.clearRect(0, 0, safeW, safeH);
            rast.ctx.drawImage(img, 0, 0, safeW, safeH);
            resolve({
              source: rast.canvas,
              width: safeW,
              height: safeH,
              close: () => {
                rast.canvas.width = 0;
                rast.canvas.height = 0;
              }
            });
            return;
          } catch {}
        }
        try {
          if (!img.width) img.width = w;
          if (!img.height) img.height = h;
        } catch {}
      }
      resolve({
        source: img,
        width: w,
        height: h,
        close: () => {}
      });
    };
    img.onerror = () => {
      cleanup();
      reject(new Error(`Failed to load background image: ${resolvedSrc}`));
    };
    img.src = resolvedSrc;
  });
}

function computeFitDrawDimensions(fit, boundsW, boundsH, srcW, srcH) {
  const safeSrcW = Math.max(1, srcW || boundsW);
  const safeSrcH = Math.max(1, srcH || boundsH);
  const aspect = safeSrcW / safeSrcH;
  if (fit === "contain") {
    const scale = Math.min(boundsW / safeSrcW, boundsH / safeSrcH);
    return { drawW: safeSrcW * scale, drawH: safeSrcH * scale };
  }
  if (fit === "cover") {
    const scale = Math.max(boundsW / safeSrcW, boundsH / safeSrcH);
    return { drawW: safeSrcW * scale, drawH: safeSrcH * scale };
  }
  if (fit === "width") {
    return { drawW: boundsW, drawH: boundsW / aspect };
  }
  if (fit === "height") {
    return { drawW: boundsH * aspect, drawH: boundsH };
  }
  return { drawW: boundsW, drawH: boundsH };
}

/**
 * Compute exact non-empty tile grid bounds for a (possibly rectangular) map across zoom levels `0..maxZoomZ`.
 */
export function computePyramidPlan(boundsW, boundsH, imgW, imgH, tilePx = TILE_PX) {
  const pyramidSpan = Math.max(1, boundsW || 0, boundsH || 0);
  const effW = imgW ? imgW * (pyramidSpan / Math.max(1, boundsW || pyramidSpan)) : (boundsW || tilePx);
  const effH = imgH ? imgH * (pyramidSpan / Math.max(1, boundsH || pyramidSpan)) : (boundsH || tilePx);
  const maxDim = Math.max(effW, effH, tilePx);
  const maxZoomZ = Math.max(0, Math.min(7, Math.ceil(Math.log2(Math.max(1, maxDim / tilePx)))));
  const levels = [];
  let totalTiles = 0;

  for (let z = 0; z <= maxZoomZ; z++) {
    const nTiles = 1 << z;
    const tileWorldSize = pyramidSpan / nTiles;
    const maxTx = Math.min(nTiles - 1, Math.max(0, Math.floor((boundsW - 0.001) / tileWorldSize)));
    const maxTy = Math.min(nTiles - 1, Math.max(0, Math.floor((boundsH - 0.001) / tileWorldSize)));
    const count = (maxTx + 1) * (maxTy + 1);
    levels.push({ z, nTiles, tileWorldSize, maxTx, maxTy, count });
    totalTiles += count;
  }

  return { maxZoomZ, pyramidSpan, levels, totalTiles };
}

function buildMipProxy(source, srcW, srcH, maxProxyPx = 4096) {
  const longest = Math.max(srcW, srcH);
  if (longest <= maxProxyPx) return null;
  const scale = maxProxyPx / longest;
  const pw = Math.max(1, Math.round(srcW * scale));
  const ph = Math.max(1, Math.round(srcH * scale));
  const work = createWorkCanvas(pw, ph);
  work.ctx.clearRect(0, 0, pw, ph);
  work.ctx.drawImage(source, 0, 0, pw, ph);
  return { source: work.canvas, width: pw, height: ph };
}

async function runPool(items, concurrency, fn, signal) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const idx = cursor++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

function isCanvasEmptyAlpha(work) {
  const data = work.ctx.getImageData(0, 0, work.canvas.width, work.canvas.height).data;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 0) return false;
  }
  return true;
}

async function sliceAndUploadPyramid({
  level,
  loadedImg = null,
  bgTiles = [],
  plan,
  pyramidDir,
  sceneBounds,
  quality,
  signal,
  skipEmptyAlpha = false,
  allPendingUploads,
  onTileProgress
}) {
  // Foundry v14 stores shared texture transforms (offset/scale/rotation/anchor/fit) in level.textures for both background and foreground
  const texCfg = level.textures || (skipEmptyAlpha ? level.foreground : level.background) || {};
  const bgOffX = Number(texCfg.offsetX) || 0;
  const bgOffY = Number(texCfg.offsetY) || 0;
  const bgScaleX = Number.isFinite(Number(texCfg.scaleX)) && Number(texCfg.scaleX) !== 0 ? Number(texCfg.scaleX) : 1;
  const bgScaleY = Number.isFinite(Number(texCfg.scaleY)) && Number(texCfg.scaleY) !== 0 ? Number(texCfg.scaleY) : 1;
  const bgRotRad = ((Number(texCfg.rotation) || 0) * Math.PI) / 180;
  const bgAnchorX = (texCfg.anchorX !== null && texCfg.anchorX !== undefined && texCfg.anchorX !== "" && Number.isFinite(Number(texCfg.anchorX))) ? Number(texCfg.anchorX) : 0.5;
  const bgAnchorY = (texCfg.anchorY !== null && texCfg.anchorY !== undefined && texCfg.anchorY !== "" && Number.isFinite(Number(texCfg.anchorY))) ? Number(texCfg.anchorY) : 0.5;
  const bgFit = texCfg.fit || "fill";
  const hasTransform = bgOffX !== 0 || bgOffY !== 0 || bgScaleX !== 1 || bgScaleY !== 1 || bgRotRad !== 0 || bgAnchorX !== 0.5 || bgAnchorY !== 0.5 || bgFit !== "fill";

  // Build clean <= 4096px mip proxy for lower zoom levels so z=0..2 stay sharp without aliasing
  const mipProxy = loadedImg ? buildMipProxy(loadedImg.source, loadedImg.width, loadedImg.height, 4096) : null;
  const tileEntries = bgTiles.map(item => prepareBakeTileRenderEntry(item.tile, item.loaded, sceneBounds));
  const work = createWorkCanvas(TILE_PX, TILE_PX, { willReadFrequently: skipEmptyAlpha });
  const sparseTiles = skipEmptyAlpha ? {} : null;
  let uploadedBaseUrl = null;

  try {
    await ensureDirectoryRecursive(pyramidDir);

    for (const lvl of plan.levels) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const zDir = `${pyramidDir}/${lvl.z}`;
      await ensureDirectoryRecursive(zDir);

      // Use anti-aliased mipProxy when downscaling > 2.5x from full source (respect max dimension for portrait maps)
      const useProxy = Boolean(mipProxy && (lvl.nTiles * TILE_PX) <= Math.max(mipProxy.width, mipProxy.height) * 1.15);
      const drawSrc = loadedImg ? (useProxy ? mipProxy.source : loadedImg.source) : null;
      const srcW = loadedImg ? (useProxy ? mipProxy.width : loadedImg.width) : 0;
      const srcH = loadedImg ? (useProxy ? mipProxy.height : loadedImg.height) : 0;
      const fitted = loadedImg ? computeFitDrawDimensions(bgFit, sceneBounds.w, sceneBounds.h, srcW, srcH) : null;

      const coords = [];
      for (let ty = 0; ty <= lvl.maxTy; ty++) {
        for (let tx = 0; tx <= lvl.maxTx; tx++) {
          coords.push({ tx, ty });
        }
      }

      const pendingUploads = [];
      const flushUploads = async (minKeep = 0) => {
        while (pendingUploads.length > minKeep) {
          await pendingUploads.shift();
        }
      };

      for (const { tx, ty } of coords) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

        const wx0 = tx * lvl.tileWorldSize;
        const wy0 = ty * lvl.tileWorldSize;
        const wx1 = wx0 + lvl.tileWorldSize;
        const wy1 = wy0 + lvl.tileWorldSize;
        const scaleToTile = TILE_PX / lvl.tileWorldSize;

        work.ctx.save();
        work.ctx.clearRect(0, 0, TILE_PX, TILE_PX);

        if (drawSrc) {
          if (!hasTransform) {
            const ix0 = Math.max(0, wx0);
            const iy0 = Math.max(0, wy0);
            const ix1 = Math.min(sceneBounds.w, wx1);
            const iy1 = Math.min(sceneBounds.h, wy1);
            if (ix1 > ix0 && iy1 > iy0) {
              const sx = (ix0 / sceneBounds.w) * srcW;
              const sy = (iy0 / sceneBounds.h) * srcH;
              const sw = ((ix1 - ix0) / sceneBounds.w) * srcW;
              const sh = ((iy1 - iy0) / sceneBounds.h) * srcH;
              const dx = (ix0 - wx0) * scaleToTile;
              const dy = (iy0 - wy0) * scaleToTile;
              const dw = (ix1 - ix0) * scaleToTile;
              const dh = (iy1 - iy0) * scaleToTile;
              work.ctx.drawImage(drawSrc, sx, sy, sw, sh, dx, dy, dw, dh);
            }
          } else {
            work.ctx.save();
            work.ctx.scale(scaleToTile, scaleToTile);
            work.ctx.translate(-wx0, -wy0);
            work.ctx.beginPath();
            work.ctx.rect(0, 0, sceneBounds.w, sceneBounds.h);
            work.ctx.clip();
            work.ctx.translate(sceneBounds.w * 0.5 + bgOffX, sceneBounds.h * 0.5 + bgOffY);
            if (bgRotRad) work.ctx.rotate(bgRotRad);
            work.ctx.scale(bgScaleX, bgScaleY);
            work.ctx.drawImage(
              drawSrc,
              -fitted.drawW * bgAnchorX,
              -fitted.drawH * bgAnchorY,
              fitted.drawW,
              fitted.drawH
            );
            work.ctx.restore();
          }
        }

        if (tileEntries.length) {
          work.ctx.save();
          work.ctx.scale(scaleToTile, scaleToTile);
          work.ctx.translate(-wx0, -wy0);
          work.ctx.beginPath();
          work.ctx.rect(0, 0, sceneBounds.w, sceneBounds.h);
          work.ctx.clip();
          for (let ti = 0; ti < tileEntries.length; ti++) {
            const te = tileEntries[ti];
            if (te.maxX <= wx0 || te.minX >= wx1 || te.maxY <= wy0 || te.minY >= wy1) continue;
            const renderedW = te.drawW * Math.abs(te.scaleX) * scaleToTile;
            const renderedH = te.drawH * Math.abs(te.scaleY) * scaleToTile;
            const useTeProxy = Boolean(te.mipProxy && Math.max(renderedW, renderedH) <= Math.max(te.mipProxy.width, te.mipProxy.height) * 1.15);
            const teSrc = useTeProxy ? te.mipProxy.source : te.loaded.source;
            work.ctx.save();
            if (te.alpha < 1) work.ctx.globalAlpha = te.alpha;
            work.ctx.translate(te.cx, te.cy);
            if (te.rotRad) work.ctx.rotate(te.rotRad);
            if (te.scaleX !== 1 || te.scaleY !== 1) work.ctx.scale(te.scaleX, te.scaleY);
            work.ctx.drawImage(
              teSrc,
              -te.drawW * te.ax + te.offX,
              -te.drawH * te.ay + te.offY,
              te.drawW,
              te.drawH
            );
            work.ctx.restore();
          }
          work.ctx.restore();
        }
        work.ctx.restore();

        if (skipEmptyAlpha && isCanvasEmptyAlpha(work)) {
          onTileProgress?.(lvl.z, false);
          continue;
        }

        if (sparseTiles) {
          const zk = String(lvl.z);
          if (!sparseTiles[zk]) sparseTiles[zk] = [];
          sparseTiles[zk].push(`${tx}_${ty}`);
        }

        const blob = await canvasToWebpBlob(work, quality);
        const file = new File([blob], `${tx}_${ty}.webp`, { type: "image/webp" });

        const upPromise = uploadFileSilent(zDir, file).then((res) => {
          if (!uploadedBaseUrl && res?.path) {
            const suffix = `/${lvl.z}/${tx}_${ty}.webp`;
            if (res.path.endsWith(suffix)) {
              uploadedBaseUrl = res.path.slice(0, -suffix.length);
            }
          }
          onTileProgress?.(lvl.z, true);
        });
        // Prevent spurious UnhandledPromiseRejection if a later concurrent upload rejects before FIFO shift() awaits it
        upPromise.catch(() => {});
        pendingUploads.push(upPromise);
        allPendingUploads.push(upPromise);
        if (pendingUploads.length >= UPLOAD_CONCURRENCY) {
          await flushUploads(UPLOAD_CONCURRENCY - 1);
        }
      }
      await flushUploads(0);
    }

    return {
      sparseTiles,
      baseUrl: uploadedBaseUrl || encodePathSegments(pyramidDir)
    };
  } finally {
    if (work?.canvas) { work.canvas.width = 0; work.canvas.height = 0; }
    if (mipProxy?.source && "width" in mipProxy.source) {
      try { mipProxy.source.width = 0; mipProxy.source.height = 0; } catch {}
    }
    for (const te of tileEntries) {
      if (te.mipProxy?.source && "width" in te.mipProxy.source) {
        try { te.mipProxy.source.width = 0; te.mipProxy.source.height = 0; } catch {}
      }
    }
  }
}

/**
 * Bake an existing Foundry v14 Scene (background/foreground image pyramids + walls/doors/lights/sounds/tiles)
 * directly in the browser via OffscreenCanvas + FilePicker.upload, producing a ready-to-use Boundless scene.
 */
export async function bakeSceneToBoundless(controller, sourceScene, {
  targetDir = null,
  levelIds = null,        // null = all levels on scene, or array of level IDs
  createCopy = false,
  removeOriginals = true,
  clearBackground = true,
  bakeStaticBgTiles = true,
  quality = 0.85,
  activateCopy = true,
  signal = null,
  onProgress = null
} = {}) {
  if (!game.user?.isGM) throw new Error("Only a GM can bake scenes into Boundless.");
  if (!sourceScene) throw new Error("No scene provided.");

  const report = (pct, text) => {
    if (signal?.aborted) return;
    try { onProgress?.({ pct: Math.max(0, Math.min(100, pct)), text }); } catch {}
  };

  const origLevels = Array.from(sourceScene.levels?.sorted || sourceScene.levels || []);
  const selectedOrigIndices = [];
  for (let i = 0; i < origLevels.length; i++) {
    if (!levelIds || levelIds.includes(origLevels[i].id)) selectedOrigIndices.push(i);
  }
  if (!selectedOrigIndices.length) throw new Error("No levels selected for baking.");

  // Guard against direct API re-baking of an already-baked scene (which would overwrite the manifest with empty geometry)
  const sceneCfg = sourceScene.flags?.[MODULE_ID] || {};
  const sceneHasBoundless = Boolean(sceneCfg.enabled || sceneCfg.manifestUrl);
  const sceneLevelId = sceneCfg.levelId || null;
  const origMultiLevel = origLevels.length > 1;
  const origDims = typeof sourceScene.getDimensions === "function" ? sourceScene.getDimensions() : null;
  const origSceneBounds = origDims
    ? {
        x: origDims.sceneX || 0,
        y: origDims.sceneY || 0,
        w: origDims.sceneWidth || sourceScene.width || 4000,
        h: origDims.sceneHeight || sourceScene.height || 4000
      }
    : null;
  const allSelectedAlreadyBaked = selectedOrigIndices.every((idx) => {
    const lvl = origLevels[idx];
    const lFlags = lvl?.flags?.[MODULE_ID];
    const coveredByScene = sceneHasBoundless && lFlags?.enabled !== false && (!sceneLevelId || lvl.id === sceneLevelId);
    const hasManifest = Boolean((lFlags?.manifestUrl && lFlags?.enabled !== false) || coveredByScene);
    const fgSrc = typeof lvl?.foreground === "string" ? lvl.foreground : lvl?.foreground?.src;
    const rawBgSrc = lvl?.background?.src || "";
    const hasBg = Boolean(rawBgSrc && !isVideoPath(rawBgSrc));
    const hasFg = Boolean(fgSrc && !isVideoPath(fgSrc));
    const baseElev = getLevelBaseElevation(lvl);
    const canBakeLevelBgTiles = bakeStaticBgTiles && (!rawBgSrc || (hasBg && clearBackground));
    const hasBgTiles = Boolean(
      canBakeLevelBgTiles &&
      Array.from(sourceScene.tiles || []).some(t => isStaticBackgroundBakeableTile(t, lvl.id, {
        baseElev,
        isMultiLevelScene: origMultiLevel,
        sceneBounds: origSceneBounds
      }))
    );
    return hasManifest && !hasBg && !hasFg && !hasBgTiles;
  });
  if (allSelectedAlreadyBaked) {
    throw new Error("Scene is already baked for Boundless. Use bakeSceneEditsToManifest() to update edits or unbakeSceneFromBoundless() to restore.");
  }

  report(2, game.i18n.localize("BOUNDLESS.Baker.StepPreparing"));

  // 1. Clone scene upfront if requested so manifest level IDs and output directory match the cloned scene
  let targetScene = sourceScene;
  let createdClone = false;
  if (createCopy) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const copyName = `${sourceScene.name} (Boundless)`;
    targetScene = await sourceScene.clone({ name: copyName }, { save: true });
    if (!targetScene) throw new Error("Failed to clone scene.");
    createdClone = true;
  }

  const outDir = String(targetDir || buildDefaultBakeDir(targetScene)).replace(/^\/+|\/+$/g, "");

  const levelJobs = [];
  const allPendingUploads = [];
  let uploadedTiles = 0;
  let processedTiles = 0;
  const levelSpecs = {};
  const allTileIdsToDelete = [];
  const allWallIdsToDelete = [];
  const allLightIdsToDelete = [];
  const allSoundIdsToDelete = [];
  const levelsToClearBg = [];
  const levelsToClearFg = [];
  let totalBakedWalls = 0, totalBakedLights = 0, totalBakedTiles = 0, totalBakedSounds = 0;
  let targetLevels = [];
  let chosenLevels = [];
  let worldPx = 4000;

  try {
    targetLevels = Array.from(targetScene.levels?.sorted || targetScene.levels || []);
    chosenLevels = selectedOrigIndices
      .map(i => targetLevels[i])
      .filter(Boolean);
    if (!chosenLevels.length) throw new Error("Target scene has no matching levels.");

    const dims = targetScene.getDimensions?.() || {
      sceneX: 0,
      sceneY: 0,
      sceneWidth: targetScene.width || 4000,
      sceneHeight: targetScene.height || 4000,
      width: targetScene.width || 4000,
      height: targetScene.height || 4000
    };
    const sceneBounds = {
      x: dims.sceneX || 0,
      y: dims.sceneY || 0,
      w: dims.sceneWidth || targetScene.width || 4000,
      h: dims.sceneHeight || targetScene.height || 4000
    };
    worldPx = Math.max(dims.width || targetScene.width || 4000, dims.height || targetScene.height || 4000);

    await ensureDirectoryRecursive(outDir);

    // 2. Inspect backgrounds & compute total tile count for accurate progress reporting
    let grandTotalTiles = 0;

    for (let idx = 0; idx < chosenLevels.length; idx++) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const level = chosenLevels[idx];
      const bgSrc = level.background?.src || "";
      const fgSrc = level.foreground?.src || "";
      const hasRasterBg = Boolean(bgSrc && !isVideoPath(bgSrc));
      const hasRasterFg = Boolean(fgSrc && !isVideoPath(fgSrc));
      const levelSlug = targetLevels.length <= 1
        ? "pyramid"
        : `lvl_${idx}_${slugifyPathPart(level.name, "lvl")}_${level.id.slice(0, 6)}`;
      const levelPyramidDir = `${outDir}/${levelSlug}`;
      const levelFgPyramidDir = `${outDir}/${levelSlug}_fg`;

      let loadedImg = null;
      let plan = null;
      if (hasRasterBg) {
        report(5, game.i18n.format("BOUNDLESS.Baker.StepLoadingBg", { level: level.name || level.id }));
        loadedImg = await loadImageSource(bgSrc, signal, { fallbackW: sceneBounds.w, fallbackH: sceneBounds.h });
      }

      // Collect and load static floor/ground tiles eligible for rasterization into the background pyramid.
      // Only rasterize floor tiles when the native background is absent or will actually be replaced by the
      // raster pyramid (`hasRasterBg && clearBackground`); otherwise keep them as virtual tiles so video
      // backgrounds are never covered and Unbake never skips stitching / loses tiles.
      const loadedBgTiles = [];
      const canBakeBgTiles = bakeStaticBgTiles && (!bgSrc || (hasRasterBg && clearBackground));
      if (canBakeBgTiles) {
        const baseElev = getLevelBaseElevation(level);
        const isMultiLevelScene = targetLevels.length > 1;
        const candidateTiles = Array.from(targetScene.tiles || [])
          .filter(t => isStaticBackgroundBakeableTile(t, level.id, { baseElev, isMultiLevelScene, sceneBounds }))
          .sort((a, b) => {
            const ea = Number.isFinite(a.elevation) ? a.elevation : baseElev;
            const eb = Number.isFinite(b.elevation) ? b.elevation : baseElev;
            if (ea !== eb) return ea - eb;
            return (a.sort || 0) - (b.sort || 0);
          });
        if (candidateTiles.length) {
          report(6, game.i18n.format("BOUNDLESS.Baker.StepLoadingBg", { level: level.name || level.id }));
          const results = new Array(candidateTiles.length);
          await runPool(
            candidateTiles.map((tile, i) => ({ tile, i })),
            UPLOAD_CONCURRENCY,
            async ({ tile, i }) => {
              try {
                const loaded = await loadImageSource(tile.texture.src, signal, {
                  fallbackW: Number(tile.width) || 0,
                  fallbackH: Number(tile.height) || 0
                });
                results[i] = { tile, loaded };
              } catch (err) {
                if (err?.name === "AbortError" || signal?.aborted) throw err;
                console.warn(`${MODULE_ID} | Could not rasterize static tile ${tile.id} (${tile.texture?.src}); keeping as virtual tile:`, err);
              }
            },
            signal
          );
          for (const entry of results) {
            if (entry) loadedBgTiles.push(entry);
          }
        }
      }

      if (loadedImg || loadedBgTiles.length) {
        let effW = loadedImg ? loadedImg.width : sceneBounds.w;
        let effH = loadedImg ? loadedImg.height : sceneBounds.h;
        if (!loadedImg && loadedBgTiles.length) {
          let maxDensity = 1;
          for (const { tile, loaded } of loadedBgTiles) {
            const tw = Number(tile.width) || 0;
            const th = Number(tile.height) || 0;
            if (tw > 0 && loaded.width > 0) maxDensity = Math.max(maxDensity, loaded.width / tw);
            if (th > 0 && loaded.height > 0) maxDensity = Math.max(maxDensity, loaded.height / th);
          }
          const clampedDensity = Math.min(2, Math.max(0.5, maxDensity));
          effW = Math.min(16384, Math.max(TILE_PX, Math.round(sceneBounds.w * clampedDensity)));
          effH = Math.min(16384, Math.max(TILE_PX, Math.round(sceneBounds.h * clampedDensity)));
        }
        plan = computePyramidPlan(sceneBounds.w, sceneBounds.h, effW, effH, TILE_PX);
        grandTotalTiles += plan.totalTiles;
      }

      let loadedFgImg = null;
      let fgPlan = null;
      if (hasRasterFg) {
        report(7, game.i18n.format("BOUNDLESS.Baker.StepLoadingBg", { level: `${level.name || level.id} (foreground)` }));
        try {
          loadedFgImg = await loadImageSource(fgSrc, signal, { fallbackW: sceneBounds.w, fallbackH: sceneBounds.h });
        } catch (err) {
          loadedImg?.close?.();
          for (const entry of loadedBgTiles) entry.loaded?.close?.();
          throw err;
        }
        fgPlan = computePyramidPlan(sceneBounds.w, sceneBounds.h, loadedFgImg.width, loadedFgImg.height, TILE_PX);
        grandTotalTiles += fgPlan.totalTiles;
      }

      levelJobs.push({
        level,
        levelSlug,
        bgSrc,
        fgSrc,
        hasRasterBg,
        hasRasterFg,
        levelPyramidDir,
        levelFgPyramidDir,
        loadedImg,
        loadedBgTiles,
        plan,
        loadedFgImg,
        fgPlan
      });
    }

    const onTileProgress = (z, didUpload) => {
      processedTiles++;
      if (didUpload) uploadedTiles++;
      const pct = 10 + Math.round((processedTiles / Math.max(1, grandTotalTiles)) * 78);
      report(pct, game.i18n.format("BOUNDLESS.Baker.StepUploading", {
        done: processedTiles,
        total: grandTotalTiles
      }));
    };

    // 3. Slice and upload WebP pyramid tiles + collect spatial data per level
    for (const job of levelJobs) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const { level, loadedImg, loadedBgTiles = [], plan, levelPyramidDir, loadedFgImg, fgPlan, levelFgPyramidDir } = job;

      const hasBg = Boolean((loadedImg || loadedBgTiles.length) && plan);
      const hasFg = Boolean(loadedFgImg && fgPlan);
      const bakedBgTileIds = new Set(loadedBgTiles.map(entry => entry.tile.id).filter(Boolean));

      let bgBaseUrl = null;
      if (hasBg) {
        const bgRes = await sliceAndUploadPyramid({
          level,
          loadedImg,
          bgTiles: loadedBgTiles,
          plan,
          pyramidDir: levelPyramidDir,
          sceneBounds,
          quality,
          signal,
          skipEmptyAlpha: false,
          allPendingUploads,
          onTileProgress
        });
        bgBaseUrl = bgRes?.baseUrl || encodePathSegments(levelPyramidDir);
        job.loadedImg?.close?.();
        job.loadedImg = null;
        for (const entry of loadedBgTiles) entry.loaded?.close?.();
        job.loadedBgTiles = [];
        if (clearBackground && job.hasRasterBg) levelsToClearBg.push(level);
      }

      let fgSparseTiles = null;
      let fgBaseUrl = null;
      if (hasFg) {
        const fgRes = await sliceAndUploadPyramid({
          level,
          loadedImg: loadedFgImg,
          plan: fgPlan,
          pyramidDir: levelFgPyramidDir,
          sceneBounds,
          quality,
          signal,
          skipEmptyAlpha: true,
          allPendingUploads,
          onTileProgress
        });
        fgSparseTiles = fgRes?.sparseTiles || null;
        fgBaseUrl = fgRes?.baseUrl || encodePathSegments(levelFgPyramidDir);
        job.loadedFgImg?.close?.();
        job.loadedFgImg = null;
        if (clearBackground) levelsToClearFg.push(level);
      }

      // 4. Collect spatial walls, doors, lights (excluding negative darkness), sounds, and remaining tiles for this level
      const spatial = controller.collectLevelSpatialData(targetScene, level, { excludeTileIds: bakedBgTileIds });
      allTileIdsToDelete.push(...bakedBgTileIds, ...spatial.tileIdsToDelete);
      allWallIdsToDelete.push(...spatial.wallIdsToDelete);
      allLightIdsToDelete.push(...spatial.lightIdsToDelete);
      allSoundIdsToDelete.push(...spatial.soundIdsToDelete);
      totalBakedTiles += bakedBgTileIds.size + spatial.tiles.length;
      totalBakedWalls += spatial.wallIdsToDelete.length;
      totalBakedLights += spatial.lightIdsToDelete.length;
      totalBakedSounds += spatial.soundIdsToDelete.length;

      const spec = {
        worldPx,
        tilePx: TILE_PX,
        simGrid: spatial.simGrid,
        simSectorPx: spatial.simSectorPx,
        bounds: { ...sceneBounds },
        tiles: spatial.tiles,
        sectors: spatial.sectors
      };
      const normalizeColorCss = (raw) => {
        if (raw === undefined || raw === null || raw === "") return null;
        const c = foundry.utils.Color.from(raw);
        return c?.valid && c.valueOf() !== 0xffffff ? c.css : null;
      };
      if (hasBg) {
        spec.pyramidBaseUrl = bgBaseUrl;
        spec.maxZoomZ = plan.maxZoomZ;
        // Only record origBackgroundSrc when no static floor tiles were baked into the pyramid;
        // otherwise Unbake must stitch the pyramid so baked floor tiles are never permanently lost.
        if (bakedBgTileIds.size > 0) {
          spec.bakedBgTilesCount = bakedBgTileIds.size;
        } else if (job.bgSrc) {
          spec.origBackgroundSrc = job.bgSrc;
        }
        const bgTint = normalizeColorCss(level.background?.tint);
        if (bgTint) spec.backgroundTint = bgTint;
        if (Number.isFinite(level.background?.alphaThreshold) && level.background.alphaThreshold !== 0.75) {
          spec.backgroundAlphaThreshold = level.background.alphaThreshold;
        }
      }
      if (hasFg) {
        spec.foregroundPyramidBaseUrl = fgBaseUrl;
        spec.foregroundMaxZoomZ = fgPlan.maxZoomZ;
        if (job.fgSrc) spec.origForegroundSrc = job.fgSrc;
        if (fgSparseTiles) spec.foregroundTiles = fgSparseTiles;
        const fgTint = normalizeColorCss(level.foreground?.tint);
        if (fgTint) spec.foregroundTint = fgTint;
        if (Number.isFinite(level.foreground?.alphaThreshold) && level.foreground.alphaThreshold !== 0.75) {
          spec.foregroundAlphaThreshold = level.foreground.alphaThreshold;
        }
      }
      attachBakedPolysIfPossible(spec, targetScene, level);
      levelSpecs[level.id] = spec;
    }

    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    // 5. Upload pyramid_manifest.json (preserve existing unbaked levels on partial multi-level in-place re-bakes)
    report(90, game.i18n.localize("BOUNDLESS.Baker.StepManifest"));
    const singleLevelId = chosenLevels.length === 1 ? chosenLevels[0].id : null;
    const isPartialMultiLevel = targetLevels.length > 1 && chosenLevels.length < targetLevels.length;
    let mergedLevelSpecs = levelSpecs;
    if (isPartialMultiLevel && !singleLevelId) {
      const existingUrl = targetScene.flags?.[MODULE_ID]?.manifestUrl;
      if (existingUrl) {
        try {
          const prevManifest = await fetchManifestJson(existingUrl, signal);
          if (prevManifest?.levels && typeof prevManifest.levels === "object") {
            mergedLevelSpecs = { ...prevManifest.levels, ...levelSpecs };
          } else if (prevManifest && typeof prevManifest === "object" && prevManifest.sectors) {
            const prevLid = targetScene.flags?.[MODULE_ID]?.levelId
              || targetLevels.find(l => !chosenLevels.includes(l))?.id;
            if (prevLid && !levelSpecs[prevLid]) {
              const { format: _fmt, ...flatSpec } = prevManifest;
              mergedLevelSpecs = { [prevLid]: flatSpec, ...levelSpecs };
            }
          }
        } catch (err) {
          if (err?.name === "AbortError" || signal?.aborted) throw new DOMException("Aborted", "AbortError");
        }
      }
    }
    const manifestObj = singleLevelId
      ? {
          format: "boundless-pyramid-v1",
          ...levelSpecs[singleLevelId]
        }
      : {
          format: "boundless-pyramid-v1",
          worldPx,
          tilePx: TILE_PX,
          levels: mergedLevelSpecs
        };

    const manifestName = (isPartialMultiLevel && singleLevelId)
      ? `${levelJobs[0]?.levelSlug || singleLevelId.slice(0, 6)}_manifest.json`
      : "pyramid_manifest.json";
    const manifestFile = new File(
      [JSON.stringify(manifestObj)],
      manifestName,
      { type: "application/json" }
    );
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const manifestUpRes = await uploadFileSilent(outDir, manifestFile);
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const manifestUrl = manifestUpRes?.path || `${encodePathSegments(outDir)}/${manifestName}`;
    controller.manifestCache?.delete?.(manifestUrl);

    // 6. Commit manifest flags FIRST so any failure or abort can never leave an in-place scene empty,
    //    then remove original embedded documents & clear background/foreground.
    report(94, game.i18n.localize("BOUNDLESS.Baker.StepUpdatingScene"));
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    const prevFlags = targetScene.flags?.[MODULE_ID] || {};
    const bakedLevelIds = chosenLevels.map(l => l.id);
    const scenePatch = {
      [`flags.${MODULE_ID}.chunkedFog`]: prevFlags.chunkedFog !== false,
      [`flags.${MODULE_ID}.virtualizeTokens`]: prevFlags.virtualizeTokens !== false,
      [`flags.${MODULE_ID}.manifestRev`]: Math.max(Date.now(), (Number(prevFlags.manifestRev) || 0) + 1),
      ...buildLevelEditClearPatch(prevFlags, bakedLevelIds)
    };

    const levelFlagSnapshots = [];
    const rollbackLevelFlags = async () => {
      const ForcedDeletion = foundry.data?.operators?.ForcedDeletion;
      const replaceOp = foundry.data?.operators?.ForcedReplacement?.create;
      for (const snap of levelFlagSnapshots) {
        try {
          if (snap.prev && Object.keys(snap.prev).length) {
            const val = typeof replaceOp === "function" ? replaceOp(snap.prev) : snap.prev;
            await snap.lvl.update({ [`flags.${MODULE_ID}`]: val });
          } else if (typeof ForcedDeletion === "function") {
            await snap.lvl.update({ [`flags.${MODULE_ID}`]: new ForcedDeletion() });
          } else {
            await snap.lvl.update({ [`flags.-=${MODULE_ID}`]: null });
          }
        } catch {}
      }
    };

    suppressAutoMountForScene(controller, targetScene.id);
    try {
      if (isPartialMultiLevel && singleLevelId) {
        const targetLvl = chosenLevels[0];
        const rawPrevLvlFlags = targetLvl.flags?.[MODULE_ID];
        const prevLvlFlags = (rawPrevLvlFlags && typeof rawPrevLvlFlags === "object") ? rawPrevLvlFlags : null;
        levelFlagSnapshots.push({ lvl: targetLvl, prev: prevLvlFlags ? structuredClone(prevLvlFlags) : null });
        const lvlPatch = {
          [`flags.${MODULE_ID}.enabled`]: true,
          [`flags.${MODULE_ID}.manifestUrl`]: manifestUrl
        };
        if (prevLvlFlags && "pyramidBaseUrl" in prevLvlFlags) lvlPatch[`flags.${MODULE_ID}.-=pyramidBaseUrl`] = null;
        if (prevLvlFlags && "foregroundPyramidBaseUrl" in prevLvlFlags) lvlPatch[`flags.${MODULE_ID}.-=foregroundPyramidBaseUrl`] = null;
        await targetLvl.update(lvlPatch);

        if (prevFlags.manifestUrl) scenePatch[`flags.${MODULE_ID}.enabled`] = true;
        try {
          await targetScene.update(scenePatch);
        } catch (flagErr) {
          await rollbackLevelFlags();
          throw flagErr;
        }
      } else {
        try {
          for (const lvl of chosenLevels) {
            const prevLvlFlags = lvl.flags?.[MODULE_ID];
            if (!prevLvlFlags || typeof prevLvlFlags !== "object") continue;
            const lvlPatch = {};
            if ("manifestUrl" in prevLvlFlags) lvlPatch[`flags.${MODULE_ID}.-=manifestUrl`] = null;
            if ("pyramidBaseUrl" in prevLvlFlags) lvlPatch[`flags.${MODULE_ID}.-=pyramidBaseUrl`] = null;
            if ("foregroundPyramidBaseUrl" in prevLvlFlags) lvlPatch[`flags.${MODULE_ID}.-=foregroundPyramidBaseUrl`] = null;
            if (prevLvlFlags.enabled === false) lvlPatch[`flags.${MODULE_ID}.-=enabled`] = null;
            if (Object.keys(lvlPatch).length) {
              levelFlagSnapshots.push({ lvl, prev: structuredClone(prevLvlFlags) });
              await lvl.update(lvlPatch);
            }
          }

          if (isPartialMultiLevel) {
            const coveredIds = new Set(Object.keys(mergedLevelSpecs));
            for (const lvl of targetLevels) {
              if (coveredIds.has(lvl.id)) continue;
              const lFlags = lvl.flags?.[MODULE_ID];
              if (lFlags?.manifestUrl || lFlags?.enabled === false) continue;
              levelFlagSnapshots.push({ lvl, prev: lFlags ? structuredClone(lFlags) : null });
              await lvl.update({ [`flags.${MODULE_ID}.enabled`]: false });
            }
          }

          scenePatch[`flags.${MODULE_ID}.enabled`] = true;
          scenePatch[`flags.${MODULE_ID}.manifestUrl`] = manifestUrl;
          if (singleLevelId) {
            scenePatch[`flags.${MODULE_ID}.levelId`] = singleLevelId;
          } else if ("levelId" in prevFlags) {
            scenePatch[`flags.${MODULE_ID}.-=levelId`] = null;
          }
          await targetScene.update(scenePatch);
        } catch (flagErr) {
          await rollbackLevelFlags();
          throw flagErr;
        }
      }

      // Scene/level now safely points to the uploaded manifest; clean up originals & source backgrounds.
      if (removeOriginals) {
        const bakedLevelIdSet = new Set(chosenLevels.map(l => l.id));
        const unbakedLevelIds = targetLevels.map(l => l.id).filter(lid => !bakedLevelIdSet.has(lid));
        const pruneOpts = { isPartial: isPartialMultiLevel, bakedLevelIdSet, unbakedLevelIds };
        // Delete Walls, AmbientLights, and AmbientSounds BEFORE Tiles so cascade-delete hooks
        // attached to tiles (e.g. Token Attacher / Mass Edit) cannot race with Wall deletion.
        await pruneOrDeleteLevelDocs(targetScene, "Wall", allWallIdsToDelete, pruneOpts);
        await pruneOrDeleteLevelDocs(targetScene, "AmbientLight", allLightIdsToDelete, pruneOpts);
        await pruneOrDeleteLevelDocs(targetScene, "AmbientSound", allSoundIdsToDelete, pruneOpts);
        await pruneOrDeleteLevelDocs(targetScene, "Tile", allTileIdsToDelete, pruneOpts);
      }

      if (clearBackground && (levelsToClearBg.length || levelsToClearFg.length)) {
        const clearMap = new Map();
        for (const lvl of levelsToClearBg) {
          clearMap.set(lvl.id, { lvl, bg: true, fg: false });
        }
        for (const lvl of levelsToClearFg) {
          const entry = clearMap.get(lvl.id) || { lvl, bg: false, fg: false };
          entry.fg = true;
          clearMap.set(lvl.id, entry);
        }
        for (const { lvl, bg, fg } of clearMap.values()) {
          const patchNull = {};
          const patchEmpty = {};
          if (bg) { patchNull["background.src"] = null; patchEmpty["background.src"] = ""; }
          if (fg) { patchNull["foreground.src"] = null; patchEmpty["foreground.src"] = ""; }
          try {
            await lvl.update(patchNull);
          } catch {
            try { await lvl.update(patchEmpty); } catch {}
          }
        }
      }

      if (!createCopy) {
        await controller.lightBatch?.clearPolyCacheDB?.(targetScene.id, game.world?.id);
      }
    } finally {
      releaseAutoMountForScene(controller, targetScene.id);
    }

    report(100, game.i18n.localize("BOUNDLESS.Baker.StepDone"));

    const hasCanvas = Boolean(globalThis.canvas?.ready && !game.settings?.get?.("core", "noCanvas"));
    if (createCopy && activateCopy) {
      await targetScene.view();
    } else if (hasCanvas && canvas.scene?.id === targetScene.id) {
      await controller.mount(targetScene, { clearTextures: true });
    }

    return {
      scene: targetScene,
      manifestUrl,
      tilesUploaded: uploadedTiles,
      levelsBaked: chosenLevels.length,
      tiles: totalBakedTiles,
      walls: totalBakedWalls,
      lights: totalBakedLights,
      sounds: totalBakedSounds
    };
  } catch (err) {
    if (allPendingUploads.length) {
      await Promise.allSettled(allPendingUploads);
    }
    if (createdClone && targetScene?.id) {
      try { await targetScene.delete(); } catch {}
    }
    throw err;
  } finally {
    for (const job of levelJobs) {
      job.loadedImg?.close?.();
      job.loadedFgImg?.close?.();
      for (const entry of (job.loadedBgTiles || [])) entry.loaded?.close?.();
    }
  }
}

// ============================================================================
// Pure helpers for Bake Edits & Unbake (fully unit-testable without Foundry)
// ============================================================================

/**
 * Pure transformation: merges virtual edits (`wallEdits`, `lightEdits`, `soundEdits`, `tileEdits`)
 * and optional newly-drawn native spatial data into a clean level manifest spec with recalculated sector keys.
 */
export function mergeEditsIntoLevelSpec(spec, {
  levelId = "",
  baseElevation = 0,
  wallEdits = null,
  lightEdits = null,
  soundEdits = null,
  tileEdits = null,
  doorStates = null,
  nativeSpatial = null
} = {}) {
  const worldPx = spec.worldPx || 100000;
  const simGrid = spec.simGrid || Math.max(4, Math.min(40, Math.ceil(worldPx / 2500)));
  const simSectorPx = spec.simSectorPx || Math.ceil(worldPx / simGrid);
  const wEdits = toPlainEditRecord(wallEdits);
  const lEdits = toPlainEditRecord(lightEdits);
  const sEdits = toPlainEditRecord(soundEdits);
  const tEdits = toPlainEditRecord(tileEdits);
  const dStates = toPlainEditRecord(doorStates);

  const newSectors = {};
  const ensureSec = (sx, sy) => {
    const cx = Math.max(0, Math.min(simGrid - 1, sx));
    const cy = Math.max(0, Math.min(simGrid - 1, sy));
    const k = `${cx}_${cy}`;
    return (newSectors[k] ??= { w: [], d: [], l: [], t: [], o: [], s: [] });
  };

  let walls = 0;
  let lights = 0;
  let sounds = 0;

  const pushWallSeg = (seg) => {
    const [x1, y1, x2, y2] = seg.c;
    if (!seg.door) {
      const segLen = Math.hypot(x2 - x1, y2 - y1);
      const parts = segLen > simSectorPx ? Math.ceil(segLen / simSectorPx) : 1;
      if (parts > 1) {
        for (let pi = 0; pi < parts; pi++) {
          const t0 = pi / parts;
          const t1 = (pi + 1) / parts;
          const ax = pi === 0 ? x1 : Math.round(x1 + (x2 - x1) * t0);
          const ay = pi === 0 ? y1 : Math.round(y1 + (y2 - y1) * t0);
          const bx = pi === parts - 1 ? x2 : Math.round(x1 + (x2 - x1) * t1);
          const by = pi === parts - 1 ? y2 : Math.round(y1 + (y2 - y1) * t1);
          const dst = ensureSec(Math.floor(((ax + bx) * 0.5) / simSectorPx), Math.floor(((ay + by) * 0.5) / simSectorPx));
          const subGid = seg.gid ? `${seg.gid}:${pi}` : undefined;
          const enc = encodeWallToSector({ ...seg, c: [ax, ay, bx, by], gid: subGid });
          dst[enc.kind].push(enc.tuple);
          walls++;
        }
        return;
      }
    }
    const cx = (x1 + x2) * 0.5;
    const cy = (y1 + y2) * 0.5;
    const dst = ensureSec(Math.floor(cx / simSectorPx), Math.floor(cy / simSectorPx));
    const enc = encodeWallToSector(seg);
    dst[enc.kind].push(enc.tuple);
    walls++;
  };

  const oldSectors = spec.sectors || {};
  for (const [sk, sec] of Object.entries(oldSectors)) {
    if (!sec) continue;
    if (sec.o?.length) {
      const target = (newSectors[sk] ??= { w: [], d: [], l: [], t: [], o: [], s: [] });
      target.o.push(...sec.o);
    }
    if (sec.w?.length) {
      for (let wi = 0; wi < sec.w.length; wi++) {
        const seg = resolveWallItem(sk, "w", wi, sec.w[wi], wEdits, dStates, levelId);
        if (!seg) continue;
        pushWallSeg(seg);
      }
    }
    if (sec.d?.length) {
      for (let di = 0; di < sec.d.length; di++) {
        const seg = resolveWallItem(sk, "d", di, sec.d[di], wEdits, dStates, levelId);
        if (!seg) continue;
        pushWallSeg(seg);
      }
    }
    if (sec.l?.length) {
      for (let li = 0; li < sec.l.length; li++) {
        const item = resolveLightItem(sk, li, sec.l[li], lEdits, baseElevation + 6);
        if (!item) continue;
        const dst = ensureSec(Math.floor(item.x / simSectorPx), Math.floor(item.y / simSectorPx));
        dst.l.push(encodeLightTuple(item));
        lights++;
      }
    }
    if (sec.s?.length) {
      for (let si = 0; si < sec.s.length; si++) {
        const item = resolveSoundItem(sk, si, sec.s[si], sEdits, baseElevation + 5);
        if (!item) continue;
        const dst = ensureSec(Math.floor(item.x / simSectorPx), Math.floor(item.y / simSectorPx));
        dst.s.push(encodeSoundTuple(item));
        sounds++;
      }
    }
  }

  const newTiles = [];
  const oldTiles = Array.isArray(spec.tiles) ? spec.tiles : [];
  for (let tid = 0; tid < oldTiles.length; tid++) {
    const resolved = resolveTileItem(tid, oldTiles[tid], tEdits, baseElevation);
    if (!resolved) continue;
    const nextTid = newTiles.length;
    newTiles.push(resolved);
    indexTileIntoSectors(resolved, nextTid, ensureSec, simGrid, simSectorPx);
  }

  // Optionally absorb newly drawn native Foundry documents into the same sector grid
  if (nativeSpatial) {
    for (const sec of Object.values(nativeSpatial.sectors || {})) {
      if (!sec) continue;
      for (const w of sec.w || []) {
        const [x1, y1, x2, y2, move, sight, light, sound, dir, extra] = w;
        pushWallSeg({
          c: [x1, y1, x2, y2],
          move: move ?? 20,
          sight: sight ?? 20,
          light: light ?? 20,
          sound: sound ?? 20,
          dir: dir || 0,
          door: 0,
          ds: 0,
          doorSound: "",
          threshold: extra?.threshold || null,
          animation: null,
          gid: extra?.gid || undefined,
          flags: extra?.flags || undefined
        });
      }
      for (const d of sec.d || []) {
        const cx = (d[0] + d[2]) * 0.5;
        const cy = (d[1] + d[3]) * 0.5;
        ensureSec(Math.floor(cx / simSectorPx), Math.floor(cy / simSectorPx)).d.push(d);
        walls++;
      }
      for (const l of sec.l || []) {
        ensureSec(Math.floor(l[0] / simSectorPx), Math.floor(l[1] / simSectorPx)).l.push(l);
        lights++;
      }
      for (const s of sec.s || []) {
        ensureSec(Math.floor(s[0] / simSectorPx), Math.floor(s[1] / simSectorPx)).s.push(s);
        sounds++;
      }
    }
    for (const tileSpec of nativeSpatial.tiles || []) {
      const nextTid = newTiles.length;
      newTiles.push(tileSpec);
      indexTileIntoSectors(tileSpec, nextTid, ensureSec, simGrid, simSectorPx);
    }
  }

  // Strip completely empty sectors to keep manifest JSON lean
  for (const [sk, sec] of Object.entries(newSectors)) {
    if (!sec.w.length && !sec.d.length && !sec.l.length && !sec.t.length && !sec.o.length && !sec.s.length) {
      delete newSectors[sk];
    }
  }

  const nextSpec = {
    ...spec,
    worldPx,
    simGrid,
    simSectorPx,
    tiles: newTiles,
    sectors: newSectors
  };
  delete nextSpec.bakedPolys;
  return {
    spec: nextSpec,
    counts: { walls, lights, sounds, tiles: newTiles.length }
  };
}

/**
 * Pure extractor: resolves all virtual Walls, AmbientLights, AmbientSounds, and Tiles
 * of a Boundless level spec (applying all pending `*Edits` and live `doorStates`) into native Foundry v14 doc payloads.
 */
export function extractNativeDocsFromLevelSpec(spec, {
  levelId = "",
  targetLevelId = levelId,
  baseElevation = 0,
  wallEdits = null,
  lightEdits = null,
  soundEdits = null,
  tileEdits = null,
  doorStates = null
} = {}) {
  const wEdits = toPlainEditRecord(wallEdits);
  const lEdits = toPlainEditRecord(lightEdits);
  const sEdits = toPlainEditRecord(soundEdits);
  const tEdits = toPlainEditRecord(tileEdits);
  const dStates = toPlainEditRecord(doorStates);

  const walls = [];
  const wallGids = [];
  const lights = [];
  const lightGids = [];
  const sounds = [];
  const soundGids = [];
  const tiles = [];
  const tileGids = [];

  for (const [sk, sec] of Object.entries(spec?.sectors || {})) {
    if (!sec) continue;
    if (sec.w?.length) {
      for (let wi = 0; wi < sec.w.length; wi++) {
        const seg = resolveWallItem(sk, "w", wi, sec.w[wi], wEdits, dStates, levelId);
        if (seg) {
          walls.push(virtualWallToDocData(seg, targetLevelId));
          wallGids.push(seg.gid || null);
        }
      }
    }
    if (sec.d?.length) {
      for (let di = 0; di < sec.d.length; di++) {
        const seg = resolveWallItem(sk, "d", di, sec.d[di], wEdits, dStates, levelId);
        if (seg) {
          walls.push(virtualWallToDocData(seg, targetLevelId));
          wallGids.push(seg.gid || null);
        }
      }
    }
    if (sec.l?.length) {
      for (let li = 0; li < sec.l.length; li++) {
        const item = resolveLightItem(sk, li, sec.l[li], lEdits, baseElevation + 6);
        if (item) {
          lights.push(virtualLightToDocData(item, targetLevelId));
          lightGids.push(item.gid || null);
        }
      }
    }
    if (sec.s?.length) {
      for (let si = 0; si < sec.s.length; si++) {
        const item = resolveSoundItem(sk, si, sec.s[si], sEdits, baseElevation + 5);
        if (item) {
          sounds.push(virtualSoundToDocData(item, targetLevelId));
          soundGids.push(item.gid || null);
        }
      }
    }
  }

  const rawTiles = Array.isArray(spec?.tiles) ? spec.tiles : [];
  for (let tid = 0; tid < rawTiles.length; tid++) {
    const item = resolveTileItem(tid, rawTiles[tid], tEdits, baseElevation);
    if (item && item.src) {
      tiles.push(virtualTileToDocData(item, targetLevelId));
      tileGids.push(item.gid || null);
    }
  }

  return { walls, wallGids, lights, lightGids, sounds, soundGids, tiles, tileGids };
}

export function getSceneManifestInfo(scene) {
  const cfg = scene?.flags?.[MODULE_ID] || {};
  return {
    cfg,
    sceneManifestUrl: cfg.manifestUrl || "",
    sceneLevelId: cfg.levelId || null
  };
}

function isWritableDataPath(url) {
  const clean = String(url || "").replace(/^\/+/, "");
  if (!clean) return false;
  if (/^https?:\/\//i.test(clean)) return false;
  if (clean.startsWith("modules/") || clean.startsWith("systems/")) return false;
  return true;
}

export function getDirAndFilename(url, fallbackDir) {
  const clean = String(url || "").split("?")[0].replace(/^\/+/, "");
  const slash = clean.lastIndexOf("/");
  if (slash <= 0 || !isWritableDataPath(clean)) {
    return { dir: fallbackDir, filename: "pyramid_manifest.json", redirected: true };
  }
  let dir = clean.slice(0, slash)
    .split("/")
    .map(seg => {
      try { return decodeURIComponent(seg); } catch { return seg; }
    })
    .join("/");
  let filename = clean.slice(slash + 1) || "pyramid_manifest.json";
  try { filename = decodeURIComponent(filename); } catch {}
  return {
    dir,
    filename,
    redirected: false
  };
}

async function fetchManifestJson(url, signal = null) {
  const routed = resolveFoundryRoute(url);
  const sep = routed.includes("?") ? "&" : "?";
  const res = await fetch(`${routed}${sep}t=${Date.now()}`, signal ? { signal } : undefined);
  if (!res.ok) throw new Error(`Failed to fetch manifest (${res.status}): ${routed}`);
  return res.json();
}

/**
 * Stitch a Boundless WebP tile pyramid back into a single raster WebP image capped at `maxDim` px
 * so unbaked scenes restore their native `level.background.src` / `level.foreground.src` safely within WebGL limits.
 */
export function computeStitchPyramidPlan({
  maxZoomZ = 0,
  worldPx = 4096,
  tilePx = TILE_PX,
  bounds = null,
  maxDim = UNBAKE_MAX_IMAGE_PX
}) {
  const b = bounds || { x: 0, y: 0, w: worldPx, h: worldPx };
  // Pyramid tiles are indexed from (0, 0) relative to (b.x, b.y) over `pyramidSpan = max(b.w, b.h)`
  // (matching `computePyramidPlan`, `sliceAndUploadPyramid`, and `boundless-pyramid.mjs`), independent of scene padding!
  const pyramidSpan = Math.max(1, Number(b.w) || 0, Number(b.h) || 0) || Math.max(1, Number(worldPx) || tilePx);
  const safeMaxZ = Math.max(0, Number(maxZoomZ) || 0);
  let chosenZ = 0;
  for (let z = safeMaxZ; z >= 0; z--) {
    const scaleZ = (tilePx * (1 << z)) / pyramidSpan;
    const estW = Math.round(b.w * scaleZ);
    const estH = Math.round(b.h * scaleZ);
    if (Math.max(estW, estH) <= maxDim) {
      chosenZ = z;
      break;
    }
  }
  const rawScaleZ = (tilePx * (1 << chosenZ)) / pyramidSpan;
  const maxSpan = Math.max(1, Number(b.w) || 0, Number(b.h) || 0);
  const scaleZ = Math.min(rawScaleZ, maxDim / maxSpan);
  const outW = Math.max(1, Math.min(maxDim, Math.round(b.w * scaleZ)));
  const outH = Math.max(1, Math.min(maxDim, Math.round(b.h * scaleZ)));
  const tileWorld = pyramidSpan / (1 << chosenZ);
  const maxIdx = (1 << chosenZ) - 1;
  const x0 = 0;
  const y0 = 0;
  const x1 = Math.min(maxIdx, Math.max(0, Math.floor((b.w - 0.001) / tileWorld)));
  const y1 = Math.min(maxIdx, Math.max(0, Math.floor((b.h - 0.001) / tileWorld)));
  return { chosenZ, pyramidSpan, scaleZ, outW, outH, tileWorld, x0, y0, x1, y1 };
}

async function stitchPyramidToWebp({
  pyramidBaseUrl,
  maxZoomZ = 0,
  worldPx = 4096,
  tilePx = TILE_PX,
  bounds = null,
  sparseTiles = null,
  maxDim = UNBAKE_MAX_IMAGE_PX,
  quality = 0.88,
  signal = null
}) {
  const { chosenZ, scaleZ, outW, outH, tileWorld, x0, y0, x1, y1 } = computeStitchPyramidPlan({
    maxZoomZ,
    worldPx,
    tilePx,
    bounds,
    maxDim
  });

  const sparseSet = (() => {
    if (sparseTiles === null || sparseTiles === undefined) return null;
    const set = new Set();
    const normEntry = (raw) => {
      const s = String(raw || "").trim().replace(/^\/+/, "").replace(/\.webp$/i, "");
      if (!s) return "";
      if (s.includes("/")) return s;
      const parts = s.split("_");
      if (parts.length === 3) return `${parts[0]}/${parts[1]}_${parts[2]}`;
      return s;
    };
    if (Array.isArray(sparseTiles)) {
      for (const entry of sparseTiles) {
        const key = normEntry(entry);
        if (key) set.add(key);
      }
      return set;
    }
    if (typeof sparseTiles === "object") {
      const list = sparseTiles[String(chosenZ)] ?? sparseTiles[chosenZ];
      if (Array.isArray(list)) {
        for (const xy of list) {
          if (Array.isArray(xy) && xy.length >= 2) {
            set.add(`${chosenZ}/${xy[0]}_${xy[1]}`);
            continue;
          }
          const clean = String(xy || "").trim().replace(/\.webp$/i, "");
          if (clean) set.add(clean.includes("/") ? clean : `${chosenZ}/${clean}`);
        }
      }
      return set;
    }
    return null;
  })();

  const work = createWorkCanvas(outW, outH);
  try {
    work.ctx.clearRect(0, 0, outW, outH);
    let drawn = 0;

    const coords = [];
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        if (sparseSet && !sparseSet.has(`${chosenZ}/${tx}_${ty}`)) continue;
        coords.push({ tx, ty });
      }
    }
    await runPool(coords, 4, async ({ tx, ty }) => {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const url = `${pyramidBaseUrl}/${chosenZ}/${tx}_${ty}.webp`;
      let img = null;
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          img = await loadImageSource(url, signal);
          lastErr = null;
          break;
        } catch (err) {
          if (err?.name === "AbortError") throw err;
          lastErr = err;
          if (attempt === 0) await new Promise(r => setTimeout(r, 250));
        }
      }
      if (!img) {
        throw lastErr || new Error(`Failed to load pyramid tile while stitching: ${url}`);
      }
      try {
        const dx = tx * tileWorld * scaleZ;
        const dy = ty * tileWorld * scaleZ;
        const dw = tileWorld * scaleZ;
        const dh = tileWorld * scaleZ;
        work.ctx.drawImage(img.source, dx, dy, dw, dh);
        drawn++;
      } finally {
        img?.close?.();
      }
    }, signal);
    if (!drawn) return null;
    return await canvasToWebpBlob(work, quality);
  } finally {
    if (work?.canvas) {
      work.canvas.width = 0;
      work.canvas.height = 0;
    }
  }
}

/**
 * Check whether a scene is eligible for Bake Edits / Unbake (Boundless enabled, not chunked).
 */
export function isSceneBoundlessEditable(scene) {
  if (!scene) return false;
  const cfg = scene.flags?.[MODULE_ID];
  const anyLevel = scene.levels?.some?.(l => l.flags?.[MODULE_ID]?.enabled);
  return Boolean(cfg?.enabled || anyLevel);
}

/**
 * Return levels on a scene that are not yet backed by Boundless (supports incremental optimization of multi-level scenes).
 */
export function getUnbakedSceneLevels(scene) {
  if (!scene) return [];
  const cfg = scene.flags?.[MODULE_ID] || {};
  const sceneEnabled = Boolean(cfg.enabled);
  const sceneLevelId = cfg.levelId || null;
  const levels = Array.from(scene.levels || []);
  return levels.filter(l => {
    const lc = l?.flags?.[MODULE_ID];
    const hasOwnManifest = Boolean(lc?.enabled === true || (lc?.manifestUrl && lc?.enabled !== false));
    if (hasOwnManifest) return false;
    const coveredByScene = sceneEnabled && lc?.enabled !== false && (!sceneLevelId || l.id === sceneLevelId);
    if (!coveredByScene) return true;
    const bgSrc = l?.background?.src || "";
    const fgSrc = typeof l?.foreground === "string" ? l.foreground : (l?.foreground?.src || "");
    const hasRasterBg = Boolean(bgSrc && !isVideoPath(bgSrc));
    const hasRasterFg = Boolean(fgSrc && !isVideoPath(fgSrc));
    return hasRasterBg || hasRasterFg;
  });
}

/**
 * Bake accumulated virtual edits (`wallEdits`, `lightEdits`, `soundEdits`, `tileEdits`)
 * and optionally newly created native documents back into clean Boundless manifest JSON(s),
 * clearing the scene edit delta flags afterwards.
 */
export async function bakeSceneEditsToManifest(controller, scene, {
  absorbNative = true,
  onProgress = null,
  signal = null
} = {}) {
  if (!scene) throw new Error("No scene provided.");
  if (!game.user?.isGM) throw new Error("Only a GM can bake edits into a Boundless manifest.");

  const report = (pct, text) => {
    try { onProgress?.({ pct: Math.max(0, Math.min(100, Math.round(pct))), text }); } catch {}
  };

  report(5, game.i18n.localize("BOUNDLESS.Baker.StepPreparing"));
  const { cfg, sceneManifestUrl, sceneLevelId } = getSceneManifestInfo(scene);
  const allLevels = Array.from(scene.levels || []);
  const prevFlags = scene.flags?.[MODULE_ID] || {};
  const fallbackDir = buildDefaultBakeDir(scene);

  const editedLevelIds = [];
  const nativeTileIdsToDelete = [];
  const nativeWallIdsToDelete = [];
  const nativeLightIdsToDelete = [];
  const nativeSoundIdsToDelete = [];
  let totalWalls = 0;
  let totalLights = 0;
  let totalSounds = 0;
  let totalTiles = 0;

  const collectNativeForLevel = (level, simGrid) => {
    if (!absorbNative) return null;
    const spatial = controller.collectLevelSpatialData(scene, level, { simGrid });
    nativeTileIdsToDelete.push(...spatial.tileIdsToDelete);
    nativeWallIdsToDelete.push(...spatial.wallIdsToDelete);
    nativeLightIdsToDelete.push(...spatial.lightIdsToDelete);
    nativeSoundIdsToDelete.push(...spatial.soundIdsToDelete);
    return spatial;
  };

  const scenePatch = {};
  const processedByLevelManifest = new Set();

  // 1. Handle per-level manifests and inline manifests first (including Kartograf exports where
  //    `level.flags.boundless.manifestUrl` inherits `scene.flags.boundless.enabled` without per-level `enabled: true`)
  // Stage 1: Fetch, validate, and merge all level manifests in memory first so partial failures never corrupt persisted manifests.
  // Deduplicate target manifest files by canonical `${dir}/${filename}` so multi-level scenes sharing one manifest file merge cleanly.
  const pendingWrites = [];
  const pendingFileMap = new Map();

  const getOrCreateFileEntry = async (manifestUrl, fallbackPath) => {
    const { dir, filename, redirected } = getDirAndFilename(manifestUrl, fallbackPath);
    const fileKey = `${dir}/${filename}`;
    let entry = pendingFileMap.get(fileKey);
    if (!entry) {
      const rawManifest = await fetchManifestJson(manifestUrl, signal);
      if (rawManifest.chunks?.baseUrl) {
        throw new Error("Chunked manifests cannot be edited in place.");
      }
      entry = {
        kind: "file",
        dir,
        filename,
        origManifest: rawManifest,
        manifest: rawManifest,
        origUrls: new Set([manifestUrl]),
        levelTargets: [],
        sceneTarget: null
      };
      pendingFileMap.set(fileKey, entry);
      pendingWrites.push(entry);
    } else {
      entry.origUrls.add(manifestUrl);
    }
    return { entry, redirected };
  };

  for (let i = 0; i < allLevels.length; i++) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const lvl = allLevels[i];
    const lcfg = lvl.flags?.[MODULE_ID];
    const levelActive = (lcfg?.enabled === true) || (Boolean(cfg.enabled) && lcfg?.enabled !== false);
    if (!levelActive || !lcfg?.manifestUrl) continue;
    const lid = lvl.id;
    const baseElev = getLevelBaseElevation(lvl);

    report(20 + Math.round((i / Math.max(1, allLevels.length)) * 30), game.i18n.format("BOUNDLESS.BakeEdits.StepLevel", { level: lvl.name || lid }));
    const levelFallback = `${fallbackDir}/lvl_${i}_${slugifyPathPart(lvl.name, "lvl")}_${lid.slice(0, 6)}`;
    const { entry, redirected } = await getOrCreateFileEntry(lcfg.manifestUrl, levelFallback);
    const rawManifest = entry.manifest;
    const isMultiLevel = Boolean(rawManifest.levels && typeof rawManifest.levels === "object");
    const targetSpec = isMultiLevel ? (rawManifest.levels[lid] || null) : rawManifest;
    if (!targetSpec) continue;
    if (targetSpec.chunks?.baseUrl) {
      throw new Error("Chunked manifests cannot be edited in place.");
    }
    const nativeSpatial = collectNativeForLevel(lvl, targetSpec.simGrid || null);
    const merged = mergeEditsIntoLevelSpec(targetSpec, {
      levelId: lid,
      baseElevation: baseElev,
      wallEdits: prevFlags.wallEdits?.[lid],
      lightEdits: prevFlags.lightEdits?.[lid],
      soundEdits: prevFlags.soundEdits?.[lid],
      tileEdits: prevFlags.tileEdits?.[lid],
      doorStates: prevFlags.doorStates,
      nativeSpatial
    });
    attachBakedPolysIfPossible(merged.spec, scene, lvl);
    entry.manifest = isMultiLevel
      ? { ...rawManifest, levels: { ...rawManifest.levels, [lid]: merged.spec } }
      : merged.spec;
    entry.levelTargets.push({ lvl, origUrl: lcfg.manifestUrl, redirected });
    totalWalls += merged.counts.walls;
    totalLights += merged.counts.lights;
    totalSounds += merged.counts.sounds;
    totalTiles += merged.counts.tiles;
    editedLevelIds.push(lid);
    processedByLevelManifest.add(lid);
  }

  // 2. Handle scene-level manifestUrl for any remaining active levels not already handled per-level
  const hasRemainingSceneLevels = allLevels.some(lvl =>
    !processedByLevelManifest.has(lvl.id) && lvl.flags?.[MODULE_ID]?.enabled !== false
  );
  if (cfg.enabled && sceneManifestUrl && hasRemainingSceneLevels) {
    report(55, game.i18n.localize("BOUNDLESS.Baker.StepManifest"));
    const { dir: sceneDir, filename: sceneFilename, redirected: sceneRedirected } = getDirAndFilename(sceneManifestUrl, fallbackDir);
    const sceneFileKey = `${sceneDir}/${sceneFilename}`;
    const existingEntry = pendingFileMap.get(sceneFileKey);
    const rawManifest = existingEntry ? existingEntry.manifest : await fetchManifestJson(sceneManifestUrl, signal);
    if (rawManifest.chunks?.baseUrl) {
      throw new Error("Chunked manifests cannot be edited in place.");
    }
    let updatedManifest = rawManifest;
    let sceneManifestTouched = false;
    const sceneTouchedLevelIds = [];
    if (rawManifest.levels && typeof rawManifest.levels === "object") {
      const nextLevels = { ...rawManifest.levels };
      for (const lvl of allLevels) {
        const lid = lvl.id;
        if (processedByLevelManifest.has(lid) || !nextLevels[lid]) continue;
        if (lvl.flags?.[MODULE_ID]?.enabled === false) continue;
        const spec = nextLevels[lid];
        if (spec.chunks?.baseUrl) continue;
        const nativeSpatial = collectNativeForLevel(lvl, spec.simGrid || null);
        const merged = mergeEditsIntoLevelSpec(spec, {
          levelId: lid,
          baseElevation: getLevelBaseElevation(lvl),
          wallEdits: prevFlags.wallEdits?.[lid],
          lightEdits: prevFlags.lightEdits?.[lid],
          soundEdits: prevFlags.soundEdits?.[lid],
          tileEdits: prevFlags.tileEdits?.[lid],
          doorStates: prevFlags.doorStates,
          nativeSpatial
        });
        attachBakedPolysIfPossible(merged.spec, scene, lvl);
        nextLevels[lid] = merged.spec;
        totalWalls += merged.counts.walls;
        totalLights += merged.counts.lights;
        totalSounds += merged.counts.sounds;
        totalTiles += merged.counts.tiles;
        editedLevelIds.push(lid);
        sceneTouchedLevelIds.push(lid);
        sceneManifestTouched = true;
      }
      updatedManifest = { ...rawManifest, levels: nextLevels };
    } else {
      const targetLvl = (sceneLevelId && scene.levels.get(sceneLevelId))
        || (typeof scene.initialLevel === "string" ? scene.levels.get(scene.initialLevel) : scene.initialLevel)
        || scene.firstLevel
        || allLevels[0];
      if (targetLvl && !processedByLevelManifest.has(targetLvl.id) && targetLvl.flags?.[MODULE_ID]?.enabled !== false) {
        const lid = targetLvl.id;
        const nativeSpatial = collectNativeForLevel(targetLvl, rawManifest.simGrid || null);
        const merged = mergeEditsIntoLevelSpec(rawManifest, {
          levelId: lid,
          baseElevation: getLevelBaseElevation(targetLvl),
          wallEdits: prevFlags.wallEdits?.[lid],
          lightEdits: prevFlags.lightEdits?.[lid],
          soundEdits: prevFlags.soundEdits?.[lid],
          tileEdits: prevFlags.tileEdits?.[lid],
          doorStates: prevFlags.doorStates,
          nativeSpatial
        });
        attachBakedPolysIfPossible(merged.spec, scene, targetLvl);
        updatedManifest = merged.spec;
        totalWalls += merged.counts.walls;
        totalLights += merged.counts.lights;
        totalSounds += merged.counts.sounds;
        totalTiles += merged.counts.tiles;
        editedLevelIds.push(lid);
        sceneTouchedLevelIds.push(lid);
        sceneManifestTouched = true;
      }
    }

    if (sceneManifestTouched) {
      if (existingEntry) {
        existingEntry.manifest = updatedManifest;
        existingEntry.origUrls.add(sceneManifestUrl);
        existingEntry.sceneTarget = { origUrl: sceneManifestUrl, redirected: sceneRedirected, levelIds: sceneTouchedLevelIds };
      } else {
        const entry = {
          kind: "file",
          dir: sceneDir,
          filename: sceneFilename,
          origManifest: rawManifest,
          manifest: updatedManifest,
          origUrls: new Set([sceneManifestUrl]),
          levelTargets: [],
          sceneTarget: { origUrl: sceneManifestUrl, redirected: sceneRedirected, levelIds: sceneTouchedLevelIds }
        };
        pendingFileMap.set(sceneFileKey, entry);
        pendingWrites.push(entry);
      }
    }
  }

  if (!editedLevelIds.length) {
    throw new Error("No Boundless manifest found on this scene.");
  }

  // Stage 2: Commit validated manifests, then immediately clear index-based edits BEFORE pruning absorbed docs.
  // If scene flag commit fails, restore overwritten manifest files on disk so indices never desync!
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const committedFiles = [];
  const committedLevelIds = [];
  const rollbackFiles = async () => {
    for (const f of committedFiles) {
      try {
        const origFile = new File([JSON.stringify(f.origManifest)], f.filename, { type: "application/json" });
        await uploadFileSilent(f.dir, origFile);
        for (const origUrl of f.origUrls) controller.manifestCache?.delete?.(origUrl);
      } catch {}
    }
  };

  suppressAutoMountForScene(controller, scene.id);
  try {
    try {
      for (const w of pendingWrites) {
        if (!w.levelTargets.length && !w.sceneTarget) continue;
        await ensureDirectoryRecursive(w.dir);
        const file = new File([JSON.stringify(w.manifest)], w.filename, { type: "application/json" });
        const upRes = await uploadFileSilent(w.dir, file);
        const finalUrl = upRes?.path || `${encodePathSegments(w.dir)}/${encodeURIComponent(w.filename)}`;
        committedFiles.push(w);
        for (const origUrl of w.origUrls) controller.manifestCache?.delete?.(origUrl);
        controller.manifestCache?.delete?.(finalUrl);
        const cleanFinal = String(finalUrl || "").split("?")[0].replace(/^\/+/, "");
        const sameUrl = (orig) => String(orig || "").split("?")[0].replace(/^\/+/, "") === cleanFinal;
        for (const lt of w.levelTargets) {
          if (lt.lvl?.id) committedLevelIds.push(lt.lvl.id);
          if (lt.redirected || !sameUrl(lt.origUrl)) {
            await lt.lvl.update?.({ [`flags.${MODULE_ID}.manifestUrl`]: finalUrl });
          }
        }
        if (w.sceneTarget) {
          if (w.sceneTarget.levelIds?.length) committedLevelIds.push(...w.sceneTarget.levelIds);
          if (w.sceneTarget.redirected || !sameUrl(w.sceneTarget.origUrl)) {
            scenePatch[`flags.${MODULE_ID}.manifestUrl`] = finalUrl;
          }
        }
      }
    } catch (err) {
      if (committedLevelIds.length) {
        const recoveryPatch = { ...scenePatch, ...buildLevelEditClearPatch(prevFlags, committedLevelIds) };
        if (Object.keys(recoveryPatch).length) {
          try { await scene.update(recoveryPatch); } catch { await rollbackFiles(); }
        }
      } else if (committedFiles.length) {
        await rollbackFiles();
      }
      throw err;
    }

    // Stage 3: Atomically clear stale index-based edits & bump manifestRev BEFORE removing absorbed native docs
    report(85, game.i18n.localize("BOUNDLESS.Baker.StepUpdatingScene"));
    Object.assign(scenePatch, buildLevelEditClearPatch(prevFlags, editedLevelIds));
    scenePatch[`flags.${MODULE_ID}.manifestRev`] = Math.max(Date.now(), (Number(prevFlags.manifestRev) || 0) + 1);
    try {
      if (Object.keys(scenePatch).length) {
        await scene.update(scenePatch);
      }
    } catch (err) {
      await rollbackFiles();
      throw err;
    }

    // Stage 4: Remove or prune absorbed native documents (edits are already cleared so indices cannot corrupt)
    if (absorbNative) {
      const editedLevelIdSet = new Set(editedLevelIds);
      const unbakedLevelIds = allLevels.map(l => l.id).filter(lid => !editedLevelIdSet.has(lid));
      const pruneOpts = { isPartial: unbakedLevelIds.length > 0, bakedLevelIdSet: editedLevelIdSet, unbakedLevelIds };
      // Delete Walls, AmbientLights, and AmbientSounds BEFORE Tiles to avoid cascade-delete races.
      await pruneOrDeleteLevelDocs(scene, "Wall", nativeWallIdsToDelete, pruneOpts);
      await pruneOrDeleteLevelDocs(scene, "AmbientLight", nativeLightIdsToDelete, pruneOpts);
      await pruneOrDeleteLevelDocs(scene, "AmbientSound", nativeSoundIdsToDelete, pruneOpts);
      await pruneOrDeleteLevelDocs(scene, "Tile", nativeTileIdsToDelete, pruneOpts);
    }

    await controller.lightBatch?.clearPolyCacheDB?.(scene.id, game.world?.id);
  } finally {
    releaseAutoMountForScene(controller, scene.id);
  }

  if (globalThis.canvas?.ready && !game.settings?.get?.("core", "noCanvas") && canvas.scene?.id === scene.id) {
    await controller.mount(scene, { clearTextures: true });
  }

  report(100, game.i18n.localize("BOUNDLESS.Baker.StepDone"));
  return {
    scene,
    levelsBaked: editedLevelIds.length,
    walls: totalWalls,
    lights: totalLights,
    sounds: totalSounds,
    tiles: totalTiles
  };
}

/**
 * Unbake a Boundless scene back into a standard native Foundry v14 scene:
 * restores virtual walls, doors, lights, ambient sounds, and tiles as native embedded documents,
 * stitches pyramid tiles back into `level.background.src` / `level.foreground.src` when missing,
 * and removes Boundless flags.
 */
export async function unbakeSceneFromBoundless(controller, scene, {
  createCopy = false,
  activateCopy = true,
  restoreImages = true,
  maxImageDim = UNBAKE_MAX_IMAGE_PX,
  onProgress = null,
  signal = null
} = {}) {
  if (!scene) throw new Error("No scene provided.");
  if (!game.user?.isGM) throw new Error("Only a GM can unbake a Boundless scene.");

  const report = (pct, text) => {
    try { onProgress?.({ pct: Math.max(0, Math.min(100, Math.round(pct))), text }); } catch {}
  };

  report(5, game.i18n.localize("BOUNDLESS.Baker.StepPreparing"));
  const { cfg, sceneManifestUrl, sceneLevelId } = getSceneManifestInfo(scene);
  const srcLevels = Array.from(scene.levels || []);
  const prevFlags = scene.flags?.[MODULE_ID] || {};

  // 1. Load manifests lazily and resolve per-level specs before cloning so unsupported formats fail cleanly
  let sceneManifest = null;
  let sceneManifestLoaded = false;

  const defaultFlatLevelId = sceneLevelId
    || (typeof scene.initialLevel === "string" ? scene.initialLevel : scene.initialLevel?.id)
    || scene.firstLevel?.id
    || srcLevels[0]?.id;

  const levelSpecEntries = [];
  for (let i = 0; i < srcLevels.length; i++) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const lvl = srcLevels[i];
    const lcfg = lvl.flags?.[MODULE_ID];
    const levelActive = (lcfg?.enabled === true) || (Boolean(cfg.enabled) && lcfg?.enabled !== false);
    if (!levelActive) continue;
    let spec = null;
    if (lcfg?.manifestUrl) {
      const lm = await fetchManifestJson(lcfg.manifestUrl, signal);
      spec = (lm.levels && typeof lm.levels === "object") ? (lm.levels[lvl.id] || null) : lm;
    } else if (cfg.enabled && sceneManifestUrl) {
      if (!sceneManifestLoaded) {
        sceneManifest = await fetchManifestJson(sceneManifestUrl, signal);
        sceneManifestLoaded = true;
        if (sceneManifest.chunks?.baseUrl) {
          throw new Error("Chunked scenes are too large to unbake into native Foundry documents.");
        }
      }
      if (sceneManifest) {
        if (sceneManifest.levels && typeof sceneManifest.levels === "object") {
          spec = sceneManifest.levels[lvl.id] || null;
        } else if (lvl.id === defaultFlatLevelId) {
          spec = sceneManifest;
        }
      }
    }
    if (!spec) continue;
    if (spec.chunks?.baseUrl) {
      throw new Error("Chunked scenes are too large to unbake into native Foundry documents.");
    }
    levelSpecEntries.push({ srcLevel: lvl, idx: i, spec });
  }

  if (!levelSpecEntries.length) {
    throw new Error("No Boundless level data found on this scene.");
  }

  // 2. Optionally clone scene first so original Boundless scene stays untouched
  let targetScene = scene;
  let createdClone = false;
  let didUnmountActive = false;
  const levelIdMap = new Map();
  const createdDocIds = { Tile: [], Wall: [], AmbientLight: [], AmbientSound: [] };
  const modifiedLevelsRollback = [];
  let savedSceneFlagsForRollback = null;

  try {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (createCopy) {
      const cloneName = `${scene.name} (Native)`;
      targetScene = await scene.clone({ name: cloneName }, { save: true });
      if (!targetScene) throw new Error("Failed to clone scene.");
      createdClone = true;
      const dstLevels = Array.from(targetScene.levels || []);
      for (let i = 0; i < srcLevels.length; i++) {
        const dst = targetScene.levels.get(srcLevels[i].id) || dstLevels[i];
        if (dst) levelIdMap.set(srcLevels[i].id, dst.id);
      }
    } else {
      for (const l of srcLevels) levelIdMap.set(l.id, l.id);
      if (globalThis.canvas?.ready && canvas.scene?.id === targetScene.id && controller?.active) {
        controller.unmount();
        didUnmountActive = true;
      }
    }

    const outDir = `${buildDefaultBakeDir(targetScene)}_unbaked`;
    const allWalls = [];
    const allLights = [];
    const allSounds = [];
    const allTiles = [];
    const wallsByGid = new Map();
    const lightsByGid = new Map();
    const soundsByGid = new Map();
    const tilesByGid = new Map();
    const docSigWithoutLevels = (doc) => {
      const copy = { ...doc };
      delete copy.levels;
      return JSON.stringify(copy);
    };
    const pendingLevelPatches = [];

    // 3. Extract native documents and optionally stitch pyramid textures back into background/foreground
    for (let i = 0; i < levelSpecEntries.length; i++) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const { srcLevel, spec } = levelSpecEntries[i];
      const srcLid = srcLevel.id;
      const dstLid = levelIdMap.get(srcLid) || srcLid;
      const dstLevel = targetScene.levels.get(dstLid);
      if (!dstLevel) continue;

      report(15 + Math.round((i / levelSpecEntries.length) * 40), game.i18n.format("BOUNDLESS.Unbake.StepLevel", { level: dstLevel.name || dstLid }));

      const extracted = extractNativeDocsFromLevelSpec(spec, {
        levelId: srcLid,
        targetLevelId: dstLid,
        baseElevation: getLevelBaseElevation(dstLevel),
        wallEdits: prevFlags.wallEdits?.[srcLid],
        lightEdits: prevFlags.lightEdits?.[srcLid],
        soundEdits: prevFlags.soundEdits?.[srcLid],
        tileEdits: prevFlags.tileEdits?.[srcLid],
        doorStates: prevFlags.doorStates
      });
      for (let wi = 0; wi < extracted.walls.length; wi++) {
        const doc = extracted.walls[wi];
        const gid = extracted.wallGids?.[wi];
        if (gid) {
          const mergeKey = `${gid}\0${docSigWithoutLevels(doc)}`;
          const prevDoc = wallsByGid.get(mergeKey);
          if (prevDoc) {
            if (!prevDoc.levels.includes(dstLid)) prevDoc.levels.push(dstLid);
            continue;
          }
          wallsByGid.set(mergeKey, doc);
        }
        allWalls.push(doc);
      }
      for (let li = 0; li < extracted.lights.length; li++) {
        const doc = extracted.lights[li];
        const gid = extracted.lightGids?.[li];
        if (gid) {
          const mergeKey = `${gid}\0${docSigWithoutLevels(doc)}`;
          const prevDoc = lightsByGid.get(mergeKey);
          if (prevDoc) {
            if (!prevDoc.levels.includes(dstLid)) prevDoc.levels.push(dstLid);
            continue;
          }
          lightsByGid.set(mergeKey, doc);
        }
        allLights.push(doc);
      }
      for (let si = 0; si < extracted.sounds.length; si++) {
        const doc = extracted.sounds[si];
        const gid = extracted.soundGids?.[si];
        if (gid) {
          const mergeKey = `${gid}\0${docSigWithoutLevels(doc)}`;
          const prevDoc = soundsByGid.get(mergeKey);
          if (prevDoc) {
            if (!prevDoc.levels.includes(dstLid)) prevDoc.levels.push(dstLid);
            continue;
          }
          soundsByGid.set(mergeKey, doc);
        }
        allSounds.push(doc);
      }
      for (let ti = 0; ti < extracted.tiles.length; ti++) {
        const doc = extracted.tiles[ti];
        const gid = extracted.tileGids?.[ti];
        if (gid) {
          const mergeKey = `${gid}\0${docSigWithoutLevels(doc)}`;
          const prevDoc = tilesByGid.get(mergeKey);
          if (prevDoc) {
            if (!prevDoc.levels.includes(dstLid)) prevDoc.levels.push(dstLid);
            continue;
          }
          tilesByGid.set(mergeKey, doc);
        }
        allTiles.push(doc);
      }

      if (restoreImages) {
        const lvlPatch = {};
        const lvlSlug = slugifyPathPart(dstLevel.name, dstLid.slice(0, 6));
        const srcLcfg = srcLevel.flags?.[MODULE_ID] || {};
        const bgPyramidUrl = srcLcfg.pyramidBaseUrl || spec.pyramidBaseUrl;
        const fgPyramidUrl = srcLcfg.foregroundPyramidBaseUrl || spec.foregroundPyramidBaseUrl;
        const effectiveBounds = srcLcfg.bounds || spec.bounds || null;
        const checkAssetExists = async (src) => {
          if (!src || typeof fetch !== "function") return false;
          try {
            const r = await fetch(resolveFoundryRoute(src), signal ? { method: "HEAD", signal } : { method: "HEAD" });
            return Boolean(r?.ok);
          } catch (err) {
            if (err?.name === "AbortError" || signal?.aborted) throw new DOMException("Aborted", "AbortError");
            return false;
          }
        };
        let restoredOrigBg = false;
        let restoredOrigFg = false;
        let stitchedBg = false;
        let stitchedFg = false;
        if (!dstLevel.background?.src) {
          if (!spec.bakedBgTilesCount && spec.origBackgroundSrc && await checkAssetExists(spec.origBackgroundSrc)) {
            lvlPatch["background.src"] = spec.origBackgroundSrc;
            restoredOrigBg = true;
            if (spec.backgroundTint) lvlPatch["background.tint"] = spec.backgroundTint;
            if (Number.isFinite(spec.backgroundAlphaThreshold)) lvlPatch["background.alphaThreshold"] = spec.backgroundAlphaThreshold;
          } else if (bgPyramidUrl) {
            const blob = await stitchPyramidToWebp({
              pyramidBaseUrl: bgPyramidUrl,
              maxZoomZ: spec.maxZoomZ ?? 0,
              worldPx: spec.worldPx || targetScene.width || 4096,
              tilePx: spec.tilePx || TILE_PX,
              bounds: effectiveBounds,
              maxDim: maxImageDim,
              signal
            });
            if (blob) {
              await ensureDirectoryRecursive(outDir);
              const fname = `bg_${i}_${lvlSlug}.webp`;
              const res = await uploadFileSilent(outDir, new File([blob], fname, { type: "image/webp" }));
              lvlPatch["background.src"] = res.path;
              stitchedBg = true;
              if (spec.backgroundTint) lvlPatch["background.tint"] = spec.backgroundTint;
              if (Number.isFinite(spec.backgroundAlphaThreshold)) lvlPatch["background.alphaThreshold"] = spec.backgroundAlphaThreshold;
            }
          }
        }
        if (!dstLevel.foreground?.src) {
          if (spec.origForegroundSrc && await checkAssetExists(spec.origForegroundSrc)) {
            lvlPatch["foreground.src"] = spec.origForegroundSrc;
            restoredOrigFg = true;
            if (spec.foregroundTint) lvlPatch["foreground.tint"] = spec.foregroundTint;
            if (Number.isFinite(spec.foregroundAlphaThreshold)) lvlPatch["foreground.alphaThreshold"] = spec.foregroundAlphaThreshold;
          } else if (fgPyramidUrl) {
            const fgBlob = await stitchPyramidToWebp({
              pyramidBaseUrl: fgPyramidUrl,
              maxZoomZ: spec.foregroundMaxZoomZ ?? spec.maxZoomZ ?? 0,
              worldPx: spec.worldPx || targetScene.width || 4096,
              tilePx: spec.tilePx || TILE_PX,
              bounds: effectiveBounds,
              sparseTiles: spec.foregroundTiles || null,
              maxDim: maxImageDim,
              signal
            });
            if (fgBlob) {
              await ensureDirectoryRecursive(outDir);
              const fname = `fg_${i}_${lvlSlug}.webp`;
              const res = await uploadFileSilent(outDir, new File([fgBlob], fname, { type: "image/webp" }));
              lvlPatch["foreground.src"] = res.path;
              stitchedFg = true;
              if (spec.foregroundTint) lvlPatch["foreground.tint"] = spec.foregroundTint;
              if (Number.isFinite(spec.foregroundAlphaThreshold)) lvlPatch["foreground.alphaThreshold"] = spec.foregroundAlphaThreshold;
            }
          }
        }
        if (Object.keys(lvlPatch).length) {
          // Baked pyramids already incorporate `level.textures` transforms (offset/scale/rotation/anchor/fit);
          // reset them only when stitching from pyramid and no untouched or original-src texture still relies on them.
          const hasUntouchedBg = Boolean(dstLevel.background?.src && !lvlPatch["background.src"]);
          const hasUntouchedFg = Boolean(dstLevel.foreground?.src && !lvlPatch["foreground.src"]);
          if (dstLevel.textures && (stitchedBg || stitchedFg) && !hasUntouchedBg && !hasUntouchedFg && !restoredOrigBg && !restoredOrigFg) {
            lvlPatch["textures.offsetX"] = 0;
            lvlPatch["textures.offsetY"] = 0;
            lvlPatch["textures.scaleX"] = 1;
            lvlPatch["textures.scaleY"] = 1;
            lvlPatch["textures.rotation"] = 0;
            lvlPatch["textures.anchorX"] = 0.5;
            lvlPatch["textures.anchorY"] = 0.5;
            lvlPatch["textures.fit"] = "fill";
          }
          pendingLevelPatches.push({ dstLevel, lvlPatch });
        }
      }
    }

    // 4. Create native embedded documents in safe chunks
    const totalDocs = allWalls.length + allLights.length + allSounds.length + allTiles.length;
    let createdDocs = 0;
    const onDocs = (batchDelta) => {
      createdDocs += batchDelta;
      const pct = 58 + Math.round((createdDocs / Math.max(1, totalDocs)) * 32);
      report(pct, game.i18n.format("BOUNDLESS.Unbake.StepDocuments", { done: createdDocs, total: totalDocs }));
    };

    const runBatched = async (docName, list) => {
      if (!list.length) return;
      for (let i = 0; i < list.length; i += DOC_CREATE_BATCH_SIZE) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const chunk = list.slice(i, i + DOC_CREATE_BATCH_SIZE);
        const created = await targetScene.createEmbeddedDocuments(docName, chunk);
        if (Array.isArray(created)) {
          for (const d of created) {
            if (d?.id) createdDocIds[docName].push(d.id);
          }
        }
        onDocs(chunk.length);
      }
    };

    await runBatched("Tile", allTiles);
    await runBatched("Wall", allWalls);
    await runBatched("AmbientLight", allLights);
    await runBatched("AmbientSound", allSounds);

    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    // 5. Commit restored level textures and clear Boundless flags from levels & scene without triggering mid-unbake remounts
    report(93, game.i18n.localize("BOUNDLESS.Baker.StepUpdatingScene"));
    const patchByLevelId = new Map();
    for (const { dstLevel, lvlPatch } of pendingLevelPatches) {
      patchByLevelId.set(dstLevel.id, { lvl: dstLevel, patch: { ...lvlPatch } });
    }
    for (const lvl of targetScene.levels || []) {
      if (lvl.flags?.[MODULE_ID]) {
        const entry = patchByLevelId.get(lvl.id) || { lvl, patch: {} };
        entry.patch[`flags.-=${MODULE_ID}`] = null;
        patchByLevelId.set(lvl.id, entry);
      }
    }

    suppressAutoMountForScene(controller, targetScene.id);
    try {
      if (targetScene.flags?.[MODULE_ID]) {
        if (!createCopy) {
          savedSceneFlagsForRollback = foundry.utils.deepClone(targetScene.flags[MODULE_ID]);
        }
        await targetScene.update({ [`flags.-=${MODULE_ID}`]: null });
      }
      for (const { lvl, patch } of patchByLevelId.values()) {
        if (!createCopy) {
          const rollback = {};
          for (const key of Object.keys(patch)) {
            if (key === `flags.-=${MODULE_ID}`) {
              if (lvl.flags?.[MODULE_ID]) rollback[`flags.${MODULE_ID}`] = foundry.utils.deepClone(lvl.flags[MODULE_ID]);
            } else {
              rollback[key] = foundry.utils.getProperty(lvl, key);
            }
          }
          modifiedLevelsRollback.push({ lvl, rollback });
        }
        await lvl.update(patch);
      }
    } finally {
      releaseAutoMountForScene(controller, targetScene.id);
    }

    if (!createCopy) {
      await controller.lightBatch?.clearPolyCacheDB?.(targetScene.id, game.world?.id);
    }

    report(100, game.i18n.localize("BOUNDLESS.Baker.StepDone"));

    const hasCanvas = Boolean(globalThis.canvas?.ready && !game.settings?.get?.("core", "noCanvas"));
    if (createCopy && activateCopy) {
      await targetScene.view();
    } else if (hasCanvas && canvas.scene?.id === targetScene.id) {
      controller.unmount({ clearTextures: true });
      await canvas.draw();
    }

    return {
      scene: targetScene,
      levelsUnbaked: levelSpecEntries.length,
      walls: allWalls.length,
      lights: allLights.length,
      sounds: allSounds.length,
      tiles: allTiles.length
    };
  } catch (err) {
    if (createdClone && targetScene?.id) {
      try { await targetScene.delete(); } catch {}
    } else if (!createdClone && targetScene?.deleteEmbeddedDocuments) {
      for (const docName of ["AmbientSound", "AmbientLight", "Wall", "Tile"]) {
        if (createdDocIds[docName].length) {
          try { await targetScene.deleteEmbeddedDocuments(docName, createdDocIds[docName]); } catch {}
        }
      }
      const counts = controller ? (controller._suppressAutoMountCounts ??= new Map()) : null;
      if (counts && targetScene?.id) counts.set(targetScene.id, (counts.get(targetScene.id) || 0) + 1);
      try {
        for (const { lvl, rollback } of modifiedLevelsRollback) {
          if (Object.keys(rollback).length) {
            try { await lvl.update(rollback); } catch {}
          }
        }
        if (savedSceneFlagsForRollback) {
          try { await targetScene.update({ [`flags.${MODULE_ID}`]: savedSceneFlagsForRollback }); } catch {}
        }
      } finally {
        if (counts && targetScene?.id) {
          const next = (counts.get(targetScene.id) || 0) - 1;
          if (next > 0) counts.set(targetScene.id, next);
          else counts.delete(targetScene.id);
        }
      }
      if (didUnmountActive && globalThis.canvas?.ready && canvas.scene?.id === targetScene.id && !controller?.active) {
        try { await controller.mount(targetScene); } catch {}
      }
    }
    throw err;
  }
}
