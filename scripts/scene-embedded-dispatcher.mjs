import { registerWrapper } from "./wrapper.mjs";

/**
 * Unified reversible `libWrapper` dispatcher for `Scene#updateEmbeddedDocuments`
 * and `Scene#deleteEmbeddedDocuments`.
 *
 * Wraps the Scene document prototype strictly via `libWrapper` (zero instance
 * monkey-patching), routes virtual Boundless documents to active editor handlers,
 * and chains remaining native documents through `wrapped(...)` so all third-party
 * `libWrapper` modules continue to run in order.
 */

const SCENE_HANDLERS = new WeakMap();
const ACTIVE_SCENES = new Set();

let _updateHandle = null;
let _deleteHandle = null;

function resolveSceneProtoPath(scene, methodName) {
  const cfgScene = globalThis.CONFIG?.Scene?.documentClass;
  const coreScene = globalThis.foundry?.documents?.Scene;

  // Prefer CONFIG.Scene.documentClass.prototype when it defines its own override
  // of `methodName` so system subclasses cannot bypass or pre-validate virtual IDs.
  if (
    cfgScene?.prototype &&
    (!scene || scene instanceof cfgScene) &&
    Object.prototype.hasOwnProperty.call(cfgScene.prototype, methodName)
  ) {
    return "CONFIG.Scene.documentClass.prototype";
  }
  if (coreScene?.prototype && (!scene || scene instanceof coreScene)) {
    return "foundry.documents.Scene.prototype";
  }
  if (cfgScene?.prototype && (!scene || scene instanceof cfgScene)) {
    return "CONFIG.Scene.documentClass.prototype";
  }
  if (coreScene?.prototype) return "foundry.documents.Scene.prototype";
  if (cfgScene?.prototype) return "CONFIG.Scene.documentClass.prototype";
  if (globalThis.Scene?.prototype) return "Scene.prototype";
  return null;
}

function ensureSceneWrappers(scene) {
  const updateAlive = Boolean(_updateHandle?.isActive?.());
  const deleteAlive = Boolean(_deleteHandle?.isActive?.());
  if (updateAlive && deleteAlive) return true;
  if (!updateAlive) _updateHandle = null;
  if (!deleteAlive) _deleteHandle = null;

  const updateProtoPath = resolveSceneProtoPath(scene, "updateEmbeddedDocuments");
  const deleteProtoPath = resolveSceneProtoPath(scene, "deleteEmbeddedDocuments");
  if (!updateProtoPath || !deleteProtoPath) return false;

  if (!_updateHandle) {
    _updateHandle = registerWrapper(
      `${updateProtoPath}.updateEmbeddedDocuments`,
      async function (wrapped, embeddedName, updates = [], operation = {}) {
        const handlersByDoc = SCENE_HANDLERS.get(this);
        const set = handlersByDoc?.get(embeddedName);
        if (!set || set.size === 0 || !Array.isArray(updates) || !updates.length) {
          return wrapped(embeddedName, updates, operation);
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
        const nativeRes = await wrapped(embeddedName, remaining, operation);
        return handledDocs.length ? [...handledDocs, ...(nativeRes || [])] : nativeRes;
      },
      { key: "virtualEditors:updateEmbeddedDocuments", type: "MIXED" }
    );
  }

  if (!_deleteHandle) {
    _deleteHandle = registerWrapper(
      `${deleteProtoPath}.deleteEmbeddedDocuments`,
      async function (wrapped, embeddedName, ids = [], operation = {}) {
        const handlersByDoc = SCENE_HANDLERS.get(this);
        const set = handlersByDoc?.get(embeddedName);
        if (!set || set.size === 0 || !Array.isArray(ids) || !ids.length) {
          return wrapped(embeddedName, ids, operation);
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
        const nativeRes = await wrapped(embeddedName, remaining, operation);
        return handledDocs.length ? [...handledDocs, ...(nativeRes || [])] : nativeRes;
      },
      { key: "virtualEditors:deleteEmbeddedDocuments", type: "MIXED" }
    );
  }

  if (!_updateHandle || !_deleteHandle) {
    _updateHandle?.unregister?.();
    _deleteHandle?.unregister?.();
    _updateHandle = null;
    _deleteHandle = null;
    return false;
  }
  return true;
}

function maybeReleaseSceneWrappers() {
  if (ACTIVE_SCENES.size > 0) return;
  _updateHandle?.unregister?.();
  _deleteHandle?.unregister?.();
  _updateHandle = null;
  _deleteHandle = null;
}

/**
 * Register a virtual embedded-document interceptor for `docName` on `scene`.
 * Returns an idempotent `unregister()` function safe to call in any order.
 */
export function registerSceneEmbeddedHandler(scene, docName, handler) {
  if (!scene || typeof scene.updateEmbeddedDocuments !== "function" || !docName || !handler) {
    return () => {};
  }
  if (!ensureSceneWrappers(scene)) {
    return () => {};
  }

  let handlersByDoc = SCENE_HANDLERS.get(scene);
  if (!handlersByDoc) {
    handlersByDoc = new Map();
    SCENE_HANDLERS.set(scene, handlersByDoc);
  }
  let set = handlersByDoc.get(docName);
  if (!set) {
    set = new Set();
    handlersByDoc.set(docName, set);
  }
  set.add(handler);
  ACTIVE_SCENES.add(scene);

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    set.delete(handler);
    if (set.size === 0) handlersByDoc.delete(docName);
    if (handlersByDoc.size === 0) {
      SCENE_HANDLERS.delete(scene);
      ACTIVE_SCENES.delete(scene);
    }
    maybeReleaseSceneWrappers();
  };
}
