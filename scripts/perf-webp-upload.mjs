import { MODULE_ID } from "./utils.mjs";
import {
  PERF_CONFIG,
  perfStats,
  wrapPathMethod
} from "./perf-patcher.mjs";

/**
 * Boundless WebP Auto-Convert on Upload (Foundry VTT v14+).
 *
 * Wraps `FilePicker.upload` strictly via `libWrapper` to convert uploaded PNG/JPEG/BMP
 * images to WebP in-browser via `OffscreenCanvas`.
 *  - Skips animated PNGs (APNG) by scanning for an `acTL` chunk before `IDAT`.
 *  - Skips files smaller than `minSizeKb` or if WebP output is not smaller than the original.
 *  - Falls back silently to uploading the original file on any decode/encode failure.
 */

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const FORMATS = {
  png: { mime: "image/png", ext: ["png"] },
  jpeg: { mime: "image/jpeg", ext: ["jpg", "jpeg"] },
  bmp: { mime: "image/bmp", ext: ["bmp"] }
};

const DEFAULT_TYPES = new Set(["png", "jpeg", "bmp"]);

/**
 * Inspect a PNG byte buffer for an APNG `acTL` chunk prior to the first `IDAT`.
 * Validates PNG signature and chunk bounds to guard against truncated/corrupt files.
 * @param {ArrayBuffer | ArrayBufferView} input
 * @returns {boolean}
 */
function scanPngChunks(input) {
  if (!input) return "invalid";
  let view;
  if (input instanceof ArrayBuffer) {
    view = new DataView(input);
  } else if (ArrayBuffer.isView(input)) {
    view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  } else {
    return "invalid";
  }

  if (view.byteLength < 20) return "invalid";
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (view.getUint8(i) !== PNG_SIG[i]) return "invalid";
  }

  let offset = 8;
  while (offset + 8 <= view.byteLength) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(
      view.getUint8(offset + 4),
      view.getUint8(offset + 5),
      view.getUint8(offset + 6),
      view.getUint8(offset + 7)
    );
    if (type === "acTL") return "apng";
    if (type === "IDAT" || type === "IEND") return "static";
    const nextOffset = offset + 12 + length;
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) return "invalid";
    if (nextOffset > view.byteLength) return "truncated";
    offset = nextOffset;
  }
  return "truncated";
}

export function isAnimatedPngBuffer(input) {
  return scanPngChunks(input) === "apng";
}

const PNG_HEADER_SCAN_BYTES = 65536;

async function isAnimatedPngFile(file) {
  if (typeof file.slice === "function" && file.size > PNG_HEADER_SCAN_BYTES) {
    const headBuf = await file.slice(0, PNG_HEADER_SCAN_BYTES).arrayBuffer();
    const status = scanPngChunks(headBuf);
    if (status === "apng") return true;
    if (status === "static" || status === "invalid") return false;
  }
  return isAnimatedPngBuffer(await file.arrayBuffer());
}

export function detectConvertibleFormat(file, allowedTypes = DEFAULT_TYPES) {
  if (!file || typeof file.name !== "string") return null;
  const dot = file.name.lastIndexOf(".");
  const ext = dot >= 0 ? file.name.slice(dot + 1).toLowerCase() : "";
  if (file.type === "image/webp" || ext === "webp") return null;
  for (const [id, fmt] of Object.entries(FORMATS)) {
    if (!allowedTypes.has(id)) continue;
    if (file.type === fmt.mime || fmt.ext.includes(ext)) return id;
  }
  return null;
}

export function toWebpFileName(name) {
  if (typeof name !== "string" || !name) return "image.webp";
  const base = name.replace(/\.[^./\\]+$/, "");
  return `${base || "image"}.webp`;
}

async function defaultEncodeWebp(file, { quality, maxDimension }) {
  if (typeof globalThis.createImageBitmap !== "function" || typeof globalThis.OffscreenCanvas !== "function") {
    return null;
  }
  const bitmap = await globalThis.createImageBitmap(file);
  try {
    let { width, height } = bitmap;
    const longest = Math.max(width, height);
    if (maxDimension > 0 && longest > maxDimension) {
      const scale = maxDimension / longest;
      width = Math.max(1, Math.round(width * scale));
      height = Math.max(1, Math.round(height * scale));
    }
    const canvasEl = new globalThis.OffscreenCanvas(width, height);
    const ctx = canvasEl.getContext("2d");
    if (!ctx) return null;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, width, height);
    const q = Math.max(0.01, Math.min(1, quality / 100));
    return await canvasEl.convertToBlob({ type: "image/webp", quality: q });
  } finally {
    try { bitmap.close(); } catch {}
  }
}

/**
 * Convert an eligible image File to WebP. Returns null if original should be uploaded as-is.
 */
export async function convertImageFileToWebp(file, opts = {}) {
  try {
    const FileCtor = globalThis.File;
    const isFileLike = file && typeof file.name === "string" && typeof file.size === "number"
      && typeof file.arrayBuffer === "function"
      && (!FileCtor || file instanceof FileCtor || opts._allowFileLike);
    if (!isFileLike) return null;

    const quality = Number.isFinite(opts.quality) ? opts.quality : (PERF_CONFIG.perfWebpQuality || 90);
    const minSizeKb = Number.isFinite(opts.minSizeKb) ? opts.minSizeKb : (PERF_CONFIG.perfWebpMinSizeKb ?? 100);
    const maxDimension = Number.isFinite(opts.maxDimension) ? opts.maxDimension : (PERF_CONFIG.perfWebpMaxDimension || 0);
    const allowedTypes = opts.allowedTypes ?? DEFAULT_TYPES;

    const format = detectConvertibleFormat(file, allowedTypes);
    if (!format) return null;
    if (file.size < minSizeKb * 1024) return null;

    if (format === "png") {
      if (await isAnimatedPngFile(file)) return null;
    }

    const encode = opts.encode ?? defaultEncodeWebp;
    const blob = await encode(file, { quality, maxDimension });
    if (!blob || blob.type !== "image/webp" || blob.size >= file.size) return null;

    const webpName = toWebpFileName(file.name);
    if (typeof FileCtor === "function") {
      return new FileCtor([blob], webpName, {
        type: "image/webp",
        lastModified: file.lastModified ?? Date.now()
      });
    }
    return {
      name: webpName,
      size: blob.size,
      type: "image/webp",
      blob
    };
  } catch (err) {
    console.warn(`${MODULE_ID} | WebP upload conversion failed, uploading original:`, err);
    return null;
  }
}

function formatBytes(bytes) {
  if (typeof globalThis.foundry?.utils?.formatFileSize === "function") {
    return foundry.utils.formatFileSize(bytes, { decimalPlaces: 1 });
  }
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

let _installed = false;

function resolveFilePickerUploadPath() {
  if (typeof globalThis.CONFIG?.ux?.FilePicker?.upload === "function") {
    return "CONFIG.ux.FilePicker.upload";
  }
  if (typeof globalThis.foundry?.applications?.apps?.FilePicker?.implementation?.upload === "function") {
    return "foundry.applications.apps.FilePicker.implementation.upload";
  }
  if (typeof globalThis.foundry?.applications?.apps?.FilePicker?.upload === "function") {
    return "foundry.applications.apps.FilePicker.upload";
  }
  return null;
}

export function installWebpUploadEngine() {
  if (_installed) return;
  _installed = true;

  const register = () => {
    const targetPath = resolveFilePickerUploadPath();
    if (!targetPath) return;

    wrapPathMethod(targetPath, async function (wrapped, source, path, file, ...rest) {
      if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfWebpUpload) {
        return wrapped(source, path, file, ...rest);
      }

      const converted = await convertImageFileToWebp(file);
      const response = await wrapped(source, path, converted ?? file, ...rest);

      if (converted && response?.path) {
        perfStats.webpUploadsConverted++;
        perfStats.webpBytesSaved += Math.max(0, (file?.size || 0) - (converted.size || 0));
        const uploadOpts = rest[1];
        if (uploadOpts?.notify !== false) {
          try {
            globalThis.ui?.notifications?.info?.(
              globalThis.game?.i18n?.format?.("BOUNDLESS.Perf.WebpConverted", {
                name: converted.name,
                from: formatBytes(file.size),
                to: formatBytes(converted.size)
              }) ?? `${converted.name} ${formatBytes(file.size)} -> ${formatBytes(converted.size)}`
            );
          } catch {}
        }
      }
      return response;
    }, { key: "upload:webpConvert", type: "WRAPPER" });
  };

  register();
  Hooks.once("ready", register);
}
