/**
 * Unified reversible dispatcher for `scene.updateEmbeddedDocuments` and
 * `scene.deleteEmbeddedDocuments`.
 *
 * Replaces duplicate independent monkey-patches in `wall-editor.mjs` and
 * `layer-editors.mjs` so unmount order never corrupts the scene prototype chain.
 */

const SCENE_STATES = new WeakMap();

function getOrInstallState(scene) {
  let st = SCENE_STATES.get(scene);
  if (st) return st;

  const origUpdate = scene.updateEmbeddedDocuments.bind(scene);
  const origDelete = scene.deleteEmbeddedDocuments.bind(scene);
  const ownUpdate = Object.prototype.hasOwnProperty.call(scene, "updateEmbeddedDocuments");
  const ownDelete = Object.prototype.hasOwnProperty.call(scene, "deleteEmbeddedDocuments");
  const rawOwnUpdate = ownUpdate ? scene.updateEmbeddedDocuments : null;
  const rawOwnDelete = ownDelete ? scene.deleteEmbeddedDocuments : null;

  st = {
    handlers: new Map(), // docName -> Set<{ onUpdate?, onDelete? }>
    origUpdate,
    origDelete,
    ownUpdate,
    ownDelete,
    rawOwnUpdate,
    rawOwnDelete,
    wrappedUpdate: null,
    wrappedDelete: null
  };

  st.wrappedUpdate = async function (embeddedName, updates = [], operation = {}) {
    const set = st.handlers.get(embeddedName);
    if (!set || set.size === 0 || !Array.isArray(updates) || !updates.length) {
      return st.origUpdate(embeddedName, updates, operation);
    }
    let remaining = updates;
    const handledDocs = [];
    for (const h of set) {
      if (typeof h.onUpdate !== "function" || !remaining.length) continue;
      const res = await h.onUpdate(remaining, operation);
      if (!res) continue;
      if (Array.isArray(res.handled) && res.handled.length) handledDocs.push(...res.handled);
      if (Array.isArray(res.remaining)) remaining = res.remaining;
    }
    if (!remaining.length) return handledDocs;
    const nativeRes = await st.origUpdate(embeddedName, remaining, operation);
    return handledDocs.length ? [...handledDocs, ...(nativeRes || [])] : nativeRes;
  };

  st.wrappedDelete = async function (embeddedName, ids = [], operation = {}) {
    const set = st.handlers.get(embeddedName);
    if (!set || set.size === 0 || !Array.isArray(ids) || !ids.length) {
      return st.origDelete(embeddedName, ids, operation);
    }
    let remaining = ids;
    const handledDocs = [];
    for (const h of set) {
      if (typeof h.onDelete !== "function" || !remaining.length) continue;
      const res = await h.onDelete(remaining, operation);
      if (!res) continue;
      if (Array.isArray(res.handled) && res.handled.length) handledDocs.push(...res.handled);
      if (Array.isArray(res.remaining)) remaining = res.remaining;
    }
    if (!remaining.length) return handledDocs;
    const nativeRes = await st.origDelete(embeddedName, remaining, operation);
    return handledDocs.length ? [...handledDocs, ...(nativeRes || [])] : nativeRes;
  };

  scene.updateEmbeddedDocuments = st.wrappedUpdate;
  scene.deleteEmbeddedDocuments = st.wrappedDelete;
  SCENE_STATES.set(scene, st);
  return st;
}

function maybeUninstallState(scene, st) {
  for (const set of st.handlers.values()) {
    if (set.size > 0) return;
  }
  if (scene.updateEmbeddedDocuments === st.wrappedUpdate) {
    if (st.ownUpdate) scene.updateEmbeddedDocuments = st.rawOwnUpdate;
    else delete scene.updateEmbeddedDocuments;
  }
  if (scene.deleteEmbeddedDocuments === st.wrappedDelete) {
    if (st.ownDelete) scene.deleteEmbeddedDocuments = st.rawOwnDelete;
    else delete scene.deleteEmbeddedDocuments;
  }
  SCENE_STATES.delete(scene);
}

/**
 * Register a virtual embedded-document interceptor for `docName` on `scene`.
 * Returns an idempotent `unregister()` function safe to call in any order.
 */
export function registerSceneEmbeddedHandler(scene, docName, handler) {
  if (!scene || typeof scene.updateEmbeddedDocuments !== "function" || !docName || !handler) {
    return () => {};
  }
  const st = getOrInstallState(scene);
  let set = st.handlers.get(docName);
  if (!set) {
    set = new Set();
    st.handlers.set(docName, set);
  }
  set.add(handler);

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    set.delete(handler);
    if (set.size === 0) st.handlers.delete(docName);
    maybeUninstallState(scene, st);
  };
}
