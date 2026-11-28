/**
 * Consolidated third-party module compatibility adapter for Boundless.
 * Centralizes optional integration with Showstopper (`showstopper`) so private
 * runtime fields and thresholds stay consistent across all streamers and overlays.
 */

export const SHOWSTOPPER_ID = "showstopper";

const SS_HIDDEN_ALPHA_THRESHOLD = 0.01;

export function getShowstopperMovementApi() {
  try {
    const mod = globalThis.game?.modules?.get?.(SHOWSTOPPER_ID);
    if (mod && !mod.active) return null;
    return mod?.api?.tokenMovement
      || globalThis.showstopper?.tokenMovement
      || globalThis.showstopper?.api?.tokenMovement
      || null;
  } catch {
    return null;
  }
}

export function isShowstopperDoorLightingEnabled() {
  try {
    return Boolean(globalThis.showstopper?.doorLighting?.isEnabled?.());
  } catch {
    return false;
  }
}

/**
 * Unified check whether Showstopper currently hides a token's primary mesh
 * (e.g. jump/finisher concealment or full elevation occlusion).
 */
export function isTokenHiddenByShowstopper(tok) {
  if (!tok) return false;
  if (tok._ssHideMesh) return true;
  const alpha = tok._ssOcclusionAlpha;
  return typeof alpha === "number" && Number.isFinite(alpha) && alpha <= SS_HIDDEN_ALPHA_THRESHOLD;
}

/**
 * Resolve a token's effective vertical elevation including Showstopper jump/visual overrides.
 */
export function getTokenEffectiveElevation(tok) {
  if (!tok) return 0;
  const isValidNum = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
  const docElev = isValidNum(tok.document?.elevation) ? Number(tok.document.elevation) : 0;
  const rawJump = tok._ssJumpState?.elevation;
  const rawVis = tok._ssVisualElevation;
  const visElev = isValidNum(rawJump) ? Number(rawJump) : (isValidNum(rawVis) ? Number(rawVis) : docElev);
  return Math.max(docElev, visElev);
}

/**
 * Toggle Showstopper's jump/flight shadow renderable flag safely.
 */
export function setTokenJumpShadowRenderable(tok, renderable) {
  const shadow = tok?._ssJumpShadow;
  if (shadow && !shadow.destroyed) {
    shadow.renderable = Boolean(renderable);
  }
}

/**
 * Restore a token mesh's visibility only when neither Foundry nor Showstopper hides it.
 */
export function restoreTokenMeshVisibility(tok) {
  if (!tok || tok.destroyed) return;
  if (tok.mesh && !tok.mesh.destroyed) {
    tok.mesh.renderable = true;
    if (tok.visible !== false && !isTokenHiddenByShowstopper(tok) && tok.mesh.visible === false) {
      tok.mesh.visible = true;
    }
  }
  setTokenJumpShadowRenderable(tok, true);
}

/**
 * Clean up Showstopper jump/flight shadow and filter state before destroying a streamed token placeable.
 */
export function cleanupTokenShowstopperState(tok) {
  if (!tok) return;
  const ssApi = getShowstopperMovementApi();
  if (typeof ssApi?.clearJumpStateForToken === "function") {
    try { ssApi.clearJumpStateForToken(tok, { destroyShadow: true }); } catch {}
  } else if (typeof ssApi?.cleanupToken === "function") {
    try { ssApi.cleanupToken(tok); } catch {}
  } else if (tok._ssJumpShadow && !tok._ssJumpShadow.destroyed) {
    try {
      tok._ssJumpShadow.parent?.removeChild?.(tok._ssJumpShadow);
      tok._ssJumpShadow.destroy?.();
    } catch {}
    tok._ssJumpShadow = null;
  }
}

/**
 * Sync Showstopper elevation perspective / hover / shadow for a newly mounted token.
 */
export function syncTokenShowstopperState(tok, controller = null) {
  const ssApi = getShowstopperMovementApi();
  if (!ssApi || !tok) return;
  try {
    if (typeof ssApi.syncToken === "function") ssApi.syncToken(tok);
    else if (typeof ssApi.updateToken === "function") ssApi.updateToken(tok);
    else controller?._scheduleShowstopperDofSync?.();
  } catch {}
}

/**
 * Remove and destroy Showstopper Depth-of-Field blur filter attached to a pooled mesh.
 */
export function cleanupMeshShowstopperDof(mesh, { destroy = true } = {}) {
  if (!mesh || !mesh._ssDofBlurFilter) return;
  try { mesh._ssDofBlurFilter.blur = 0; } catch {}
  if (Array.isArray(mesh.filters) && mesh.filters.length) {
    const idx = mesh.filters.indexOf(mesh._ssDofBlurFilter);
    if (idx !== -1) {
      mesh.filters.splice(idx, 1);
      if (mesh.filters.length === 0) mesh.filters = null;
    }
  }
  if (destroy) {
    try { mesh._ssDofBlurFilter.destroy?.(); } catch {}
    mesh._ssDofBlurFilter = null;
  }
}

/**
 * Apply Showstopper elevation Depth-of-Field blur immediately to a newly streamed mesh.
 */
export function syncShowstopperMeshDof(mesh) {
  if (!mesh || mesh.destroyed) return;
  const ssApi = getShowstopperMovementApi();
  if (typeof ssApi?.syncMeshDof === "function") {
    try { ssApi.syncMeshDof(mesh); } catch {}
  }
}

/**
 * Notify Showstopper that Boundless supporting surfaces (roofs/virtual tiles) changed.
 */
export function notifyShowstopperSurfacesInvalidated(controller = null) {
  if (controller) controller._showstopperDirty = true;
  const ssApi = getShowstopperMovementApi();
  if (typeof ssApi?.invalidateSurfaces === "function") {
    try { ssApi.invalidateSurfaces(); } catch {}
  }
}
