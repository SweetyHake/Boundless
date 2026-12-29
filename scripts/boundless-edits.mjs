import { extractLightStyle } from "./light-batch.mjs";
import { bakeSceneToBoundless, bakeSceneEditsToManifest, unbakeSceneFromBoundless } from "./scene-baker.mjs";
import {
  serializeTileDoc,
  indexTileIntoSectors,
  serializeWallDoc,
  encodeWallToSector,
  serializeLightDoc,
  encodeLightTuple,
  serializeSoundDoc,
  encodeSoundTuple
} from "./spatial-codec.mjs";
import { MODULE_ID, getLevelBaseElevation } from "./utils.mjs";

export const editsMethods = {
  _loadWallEdits(scene) {
    this.wallEdits.clear();
    const raw = scene?.flags?.[MODULE_ID]?.wallEdits;
    if (raw && typeof raw === "object") {
      for (const [lid, mapObj] of Object.entries(raw)) {
        if (!mapObj || typeof mapObj !== "object") continue;
        const levelMap = new Map();
        for (const [wKey, val] of Object.entries(mapObj)) {
          if (val === null) {
            levelMap.set(wKey, null);
          } else if (
            val && typeof val === "object" &&
            Array.isArray(val.c) && val.c.length === 4 && val.c.every(Number.isFinite)
          ) {
            levelMap.set(wKey, val);
          }
        }
        if (levelMap.size) this.wallEdits.set(lid, levelMap);
      }
    }
    this.wallEditsRev++;
  },

  resolveVirtualWall(levelId, kind, sk, idx, raw) {
    const wKey = `${sk}:${kind}:${idx}`;
    const levelMap = this.wallEdits.get(levelId);
    if (levelMap && levelMap.has(wKey)) {
      const ov = levelMap.get(wKey);
      if (ov === null) return null;
      const rawExtra = kind === "d" ? raw?.[6] : raw?.[9];
      const gid = ov.gid || rawExtra?.gid;
      return {
        kind,
        levelId,
        sk,
        idx,
        wKey,
        c: ov.c,
        move: ov.move ?? 20,
        sight: ov.sight ?? 20,
        light: ov.light ?? 20,
        sound: ov.sound ?? 20,
        dir: ov.dir || 0,
        door: ov.door || 0,
        ds: ov.ds || 0,
        doorSound: ov.doorSound || "",
        threshold: ov.threshold || null,
        animation: (ov.animation?.type && ov.animation?.texture) ? ov.animation : null,
        ...(gid ? { gid } : {}),
        ...(ov.flags ? { flags: ov.flags } : {})
      };
    }
    if (!raw) return null;
    if (kind === "d") {
      const [x1, y1, x2, y2, doorType, defaultDs, extra] = raw;
      return {
        kind: "d",
        levelId,
        sk,
        idx,
        wKey,
        c: [x1, y1, x2, y2],
        move: extra?.move ?? 20,
        sight: extra?.sight ?? 20,
        light: extra?.light ?? 20,
        sound: extra?.sound ?? 20,
        dir: extra?.dir || 0,
        door: doorType || 1,
        ds: defaultDs || 0,
        doorSound: extra?.doorSound || "",
        threshold: extra?.threshold || null,
        animation: (extra?.animation?.type && extra?.animation?.texture) ? extra.animation : null,
        ...(extra?.gid ? { gid: extra.gid } : {}),
        ...(extra?.flags ? { flags: extra.flags } : {})
      };
    }
    const [x1, y1, x2, y2, move, sight, light, sound, dir, extra] = raw;
    return {
      kind: "w",
      levelId,
      sk,
      idx,
      wKey,
      c: [x1, y1, x2, y2],
      move: move ?? 20,
      sight: sight ?? 20,
      light: light ?? 20,
      sound: sound ?? 20,
      dir: dir || 0,
      door: 0,
      ds: 0,
      ...(extra?.gid ? { gid: extra.gid } : {}),
      ...(extra?.flags ? { flags: extra.flags } : {}),
      doorSound: "",
      threshold: extra?.threshold || null,
      animation: null
    };
  },

  setVirtualWallEditLocal(levelId, wKey, value) {
    let levelMap = this.wallEdits.get(levelId);
    if (!levelMap) {
      levelMap = new Map();
      this.wallEdits.set(levelId, levelMap);
    }
    levelMap.set(wKey, value);
    this.wallEditsRev++;
  },

  applyVirtualWallChangesLocal() {
    for (const [, data] of this.simSectors) {
      if (data.level?.edges) {
        for (const eid of data.edgeIds) data.level.edges.delete(eid);
      }
    }
    this.simSectors.clear();
    this.lastSimKey = "";

    // Preserve doorStates for doors on non-visible levels or currently unloaded chunks so LRU eviction never wipes persisted state
    for (const dKey of Array.from(new Set([...this.openDoors.keys(), ...this.doorStates.keys()]))) {
      const info = this._resolveDoorByKey(dKey);
      if (!info) {
        let sectorLoaded = false;
        if (typeof dKey === "string") {
          const sep = dKey.indexOf("::");
          if (sep > 0) {
            const lid = dKey.slice(0, sep);
            const parts = dKey.slice(sep + 2).split("_");
            const layer = this.levelLayers.get(lid);
            if (layer && parts.length === 3 && layer.spec?.sectors?.[`${parts[0]}_${parts[1]}`]) {
              sectorLoaded = true;
            }
          }
        }
        this._clearClosingDoorTimer?.(dKey);
        this.openDoors.delete(dKey);
        if (sectorLoaded) this.doorStates.delete(dKey);
        continue;
      }
      const curDs = this.getCurrentDoorState(dKey, info.defaultDs);
      if ((curDs === 1) !== (info.defaultDs === 1)) {
        const dx = (info.ptA.x + info.ptB.x) * 0.5;
        const dy = (info.ptA.y + info.ptB.y) * 0.5;
        this.openDoors.set(dKey, { levelId: info.levelId, x: dx, y: dy, sx: info.sx, sy: info.sy, eid: info.eid });
      } else {
        this.openDoors.delete(dKey);
      }
    }

    this.updateSimAndLightBubbles(true);
    this.wallEditor.syncViewport(true);
    this.scheduleLightBatchRebuild();
  },

  _loadGenericEdits(scene, flagName, targetMap) {
    targetMap.clear();
    const raw = scene?.flags?.[MODULE_ID]?.[flagName];
    const isTile = flagName === "tileEdits";
    if (raw && typeof raw === "object") {
      for (const [lid, mapObj] of Object.entries(raw)) {
        if (!mapObj || typeof mapObj !== "object") continue;
        const levelMap = new Map();
        for (const [k, val] of Object.entries(mapObj)) {
          if (val === null) {
            levelMap.set(k, null);
          } else if (val && typeof val === "object") {
            if (!Number.isFinite(val.x) || !Number.isFinite(val.y)) continue;
            if (isTile && (!Number.isFinite(val.w) || val.w <= 0 || !Number.isFinite(val.h) || val.h <= 0)) continue;
            levelMap.set(k, val);
          }
        }
        if (levelMap.size) targetMap.set(lid, levelMap);
      }
    }
  },

  _loadLightEdits(scene) {
    this._loadGenericEdits(scene, "lightEdits", this.lightEdits);
    this.lightEditsRev++;
  },

  _loadSoundEdits(scene) {
    this._loadGenericEdits(scene, "soundEdits", this.soundEdits);
    this.soundEditsRev++;
  },

  _loadTileEdits(scene) {
    this._loadGenericEdits(scene, "tileEdits", this.tileEdits);
    this.tileEditsRev++;
  },

  resolveVirtualLight(levelId, sk, idx, raw, level = null) {
    const lKey = `${sk}:l:${idx}`;
    const defaultElev = getLevelBaseElevation(level) + 6;
    const levelMap = this.lightEdits.get(levelId);
    if (levelMap && levelMap.has(lKey)) {
      const ov = levelMap.get(lKey);
      if (ov === null) return null;
      const rawEx = (raw?.[8] && typeof raw[8] === "object") ? raw[8] : null;
      const gid = ov.gid || rawEx?.gid;
      return {
        levelId, sk, idx, lKey,
        x: ov.x, y: ov.y,
        dim: ov.dim ?? 0, bright: ov.bright ?? 0,
        color: ov.color ?? null, alpha: ov.alpha ?? 0.5,
        anim: ov.anim || "",
        elevation: Number.isFinite(ov.elevation) ? ov.elevation : defaultElev,
        hidden: Boolean(ov.hidden),
        walls: ov.walls !== false,
        angle: ov.angle ?? 360,
        rotation: ov.rotation ?? 0,
        darkMin: ov.darkMin ?? 0,
        darkMax: ov.darkMax ?? 1,
        reverse: Boolean(ov.reverse),
        shadows: Number.isFinite(Number(ov.shadows)) ? Number(ov.shadows) : 0,
        contrast: Number.isFinite(Number(ov.contrast)) ? Number(ov.contrast) : 0,
        saturation: Number.isFinite(Number(ov.saturation)) ? Number(ov.saturation) : 0,
        ...(gid ? { gid } : {}),
        ...(ov.flags ? { flags: ov.flags } : {}),
        ...extractLightStyle(ov)
      };
    }
    if (!raw) return null;
    const [x, y, dim, bright, color, alpha, anim, customElev, extra] = raw;
    const ex = extra && typeof extra === "object" ? extra : null;
    if (!ex) {
      return {
        levelId, sk, idx, lKey,
        x, y, dim: dim || 0, bright: bright || 0,
        color: color ?? null, alpha: alpha ?? 0.5, anim: anim || "",
        elevation: Number.isFinite(customElev) ? customElev : defaultElev,
        hidden: false, walls: true, angle: 360, rotation: 0, darkMin: 0, darkMax: 1,
        speed: 3, intensity: 3, reverse: false, attenuation: 0.5, luminosity: 0.5,
        shadows: 0, contrast: 0, saturation: 0, coloration: null
      };
    }
    return {
      levelId, sk, idx, lKey,
      x, y, dim: dim || 0, bright: bright || 0,
      color: color ?? null, alpha: alpha ?? 0.5, anim: anim || "",
      elevation: Number.isFinite(customElev) ? customElev : defaultElev,
      hidden: Boolean(ex.hidden),
      walls: ex.walls !== false,
      angle: ex.angle ?? 360,
      rotation: ex.rotation ?? 0,
      darkMin: ex.darkMin ?? 0,
      darkMax: ex.darkMax ?? 1,
      reverse: Boolean(ex.reverse),
      shadows: Number.isFinite(Number(ex.shadows)) ? Number(ex.shadows) : 0,
      contrast: Number.isFinite(Number(ex.contrast)) ? Number(ex.contrast) : 0,
      saturation: Number.isFinite(Number(ex.saturation)) ? Number(ex.saturation) : 0,
      ...(ex.gid ? { gid: ex.gid } : {}),
      ...(ex.flags ? { flags: ex.flags } : {}),
      ...extractLightStyle(ex)
    };
  },

  setVirtualLightEditLocal(levelId, lKey, value) {
    let m = this.lightEdits.get(levelId);
    if (!m) { m = new Map(); this.lightEdits.set(levelId, m); }
    m.set(lKey, value);
    this.lightEditsRev++;
  },

  applyVirtualLightChangesLocal() {
    for (const [lid, ls] of this.dynamicLights) {
      this._emit("dynamicLightRetire", { id: lid, light: ls, meta: this.lightBatch.lightMetaById.get(lid) || null });
      if (ls && !ls.destroyed) {
        try { ls.destroy(); } catch {}
      }
    }
    this.dynamicLights.clear();
    this.lastDynLightKey = "";
    this.scheduleLightBatchRebuild();
    this.layerEditors.syncLighting(true);
  },

  resolveVirtualSound(levelId, sk, idx, raw, level = null) {
    const sKey = `${sk}:s:${idx}`;
    const defaultElev = getLevelBaseElevation(level) + 5;
    const levelMap = this.soundEdits.get(levelId);
    if (levelMap && levelMap.has(sKey)) {
      const ov = levelMap.get(sKey);
      if (ov === null) return null;
      const rawEx = (raw?.[10] && typeof raw[10] === "object") ? raw[10] : null;
      const gid = ov.gid || rawEx?.gid;
      return {
        levelId, sk, idx, sKey,
        x: ov.x, y: ov.y, radius: ov.radius ?? 20, path: ov.path || "",
        volume: ov.volume ?? 0.6, walls: ov.walls !== false, easing: ov.easing !== false,
        repeat: ov.repeat !== false,
        effects: ov.effects || undefined,
        darkMin: ov.darkMin ?? 0, darkMax: ov.darkMax ?? 1,
        elevation: Number.isFinite(ov.elevation) ? ov.elevation : defaultElev,
        hidden: Boolean(ov.hidden),
        ...(gid ? { gid } : {}),
        ...(ov.flags ? { flags: ov.flags } : {})
      };
    }
    if (!raw) return null;
    const [x, y, radius, path, volume, walls, easing, darkMin, darkMax, customElev, extra] = raw;
    const ex = extra && typeof extra === "object" ? extra : null;
    return {
      levelId, sk, idx, sKey,
      x, y, radius: Number.isFinite(radius) ? radius : 20, path: path || "",
      volume: volume ?? 0.6, walls: walls !== false, easing: easing !== false,
      repeat: ex?.repeat !== false,
      effects: ex?.effects || undefined,
      darkMin: darkMin ?? 0, darkMax: darkMax ?? 1,
      elevation: Number.isFinite(customElev) ? customElev : defaultElev,
      hidden: Boolean(ex?.hidden),
      ...(ex?.gid ? { gid: ex.gid } : {}),
      ...(ex?.flags ? { flags: ex.flags } : {})
    };
  },

  setVirtualSoundEditLocal(levelId, sKey, value) {
    let m = this.soundEdits.get(levelId);
    if (!m) { m = new Map(); this.soundEdits.set(levelId, m); }
    m.set(sKey, value);
    this.soundEditsRev++;
  },

  applyVirtualSoundChangesLocal() {
    this.audioStreamer.lastKey = null;
    this.audioStreamer.update(
      this.visibleLevelLayers,
      this.getViewportWorldRect(0.28),
      (lid, sk, idx, raw, lvl) => this.resolveVirtualSound(lid, sk, idx, raw, lvl)
    );
    this.layerEditors.syncSounds(true);
  },

  resolveVirtualTile(levelId, tid, raw, level = null) {
    const rev = this.tileEditsRev || 0;
    const defaultElev = getLevelBaseElevation(level);
    const levelMap = this.tileEdits?.get?.(levelId);
    let cache = this._resolvedTileCache;
    if (!cache || this._resolvedTileCacheRev !== rev) {
      cache = new Map();
      this._resolvedTileCache = cache;
      this._resolvedTileCacheRev = rev;
    }
    const cacheKey = `${levelId}::${tid}`;
    const hit = cache.get(cacheKey);
    if (hit && hit.raw === raw && hit.defaultElev === defaultElev && hit.levelMap === levelMap) {
      return hit.spec;
    }
    const tKey = `t:${tid}`;
    let spec = null;
    if (levelMap && levelMap.has(tKey)) {
      const ov = levelMap.get(tKey);
      if (ov !== null) {
        const preserved = {};
        if (raw && typeof raw === "object") {
          for (const k of ["minZ", "maxZ", "sortLayer", "hoverFade", "surfaceMode", "walkable", "gid"]) {
            if (raw[k] !== undefined) preserved[k] = raw[k];
          }
        }
        spec = { levelId, tid, tKey, ...preserved, ...ov, elevation: Number.isFinite(ov.elevation) ? ov.elevation : defaultElev };
      }
    } else if (raw) {
      spec = { levelId, tid, tKey, ...raw, elevation: Number.isFinite(raw.elevation) ? raw.elevation : defaultElev };
    }
    cache.set(cacheKey, { raw, defaultElev, levelMap, spec });
    return spec;
  },

  setVirtualTileEditLocal(levelId, tKey, value) {
    let m = this.tileEdits.get(levelId);
    if (!m) { m = new Map(); this.tileEdits.set(levelId, m); }
    m.set(tKey, value);
    this.tileEditsRev++;
  },

  setVirtualTilesVisible(visible) {
    const v = Boolean(visible);
    for (const vt of this.activeVirtualTiles.values()) {
      if (vt?.mesh && !vt.mesh.destroyed) vt.mesh.visible = v;
    }
  },

  applyVirtualTileChangesLocal() {
    for (const [fullId, vt] of this.activeVirtualTiles) {
      this._emit("virtualTileRetire", { key: fullId, vt, mesh: vt.mesh });
      if (vt.mesh) this.retireMesh(vt.mesh);
    }
    this.activeVirtualTiles.clear();
    this._trackedOccVirtualTiles?.clear();
    this.virtualTilePending.clear();
    this.pendingVirtualTileMounts = [];
    this._pendingVirtualTileKeys.clear();
    for (const layer of this.visibleLevelLayers) layer.lastTileKey = "";
    this.updatePyramid();
    this.layerEditors.syncTiles(true);
    this._occlusionDirty = true;
    this._markDepthDirty({ syncElev: true });
  },

  _markLocalEditEcho(kind) {
    this._localEditEchoCounts ??= new Map();
    let set = this._localEditEchoCounts.get(kind);
    if (!set) {
      set = new Set();
      this._localEditEchoCounts.set(kind, set);
    }
    const token = {};
    set.add(token);
    return () => {
      const cur = this._localEditEchoCounts?.get(kind);
      if (!cur) return;
      cur.delete(token);
      if (cur.size === 0) this._localEditEchoCounts.delete(kind);
    };
  },

  _consumeLocalEditEcho(kind, userId) {
    if (!this._localEditEchoCounts) return false;
    const set = this._localEditEchoCounts.get(kind);
    if (!set || set.size === 0) return false;
    if (userId && game.user?.id && userId !== game.user.id) return false;
    const first = set.values().next().value;
    set.delete(first);
    if (set.size === 0) this._localEditEchoCounts.delete(kind);
    return true;
  },

  onSceneUpdate(scene, changes, userId = null) {
    if (scene?.id && this._suppressAutoMountCounts?.get?.(scene.id) > 0) return;
    if (!globalThis.canvas?.ready || scene?.id !== globalThis.canvas.scene?.id) return;

    const isForcedDel = (v) => Boolean(globalThis.foundry?.data?.operators?.ForcedDeletion && v instanceof foundry.data.operators.ForcedDeletion);
    const flagChanges = changes?.flags?.[MODULE_ID];
    const flagDeleted = Boolean(
      (changes?.flags && (`-=${MODULE_ID}` in changes.flags)) ||
      flagChanges === null ||
      isForcedDel(flagChanges)
    );

    const hasManifestRev = Boolean(flagChanges && typeof flagChanges === "object" && "manifestRev" in flagChanges);
    if (flagDeleted || (flagChanges && typeof flagChanges === "object" && (
      "enabled" in flagChanges || "-=enabled" in flagChanges ||
      "manifestUrl" in flagChanges || "-=manifestUrl" in flagChanges ||
      "levelId" in flagChanges || "-=levelId" in flagChanges ||
      hasManifestRev
    ))) {
      if (hasManifestRev) {
        const sceneUrl = scene?.flags?.[MODULE_ID]?.manifestUrl;
        if (sceneUrl) this.manifestCache?.delete?.(String(sceneUrl));
        for (const l of scene?.levels || []) {
          const lu = l?.flags?.[MODULE_ID]?.manifestUrl;
          if (lu) this.manifestCache?.delete?.(String(lu));
        }
        this.lightBatch?.clearPolyCacheDB?.(scene.id, game.world?.id)?.catch?.(() => {});
      }
      this.mount(scene, { clearTextures: hasManifestRev });
      return;
    }

    if (this._mounting) {
      this._pendingSceneUpdates ??= [];
      if (this._pendingSceneUpdates.length < 32) {
        this._pendingSceneUpdates.push({ changes, userId });
      }
      return;
    }

    if (!this.active) return;

    if (changes?.fog || "tokenVision" in (changes || {})) {
      this.fogManager.mount(scene);
      this.tokenStreamer.onVisibilityChanged();
    }

    if (!flagChanges || typeof flagChanges !== "object") return;

    if ("wallEdits" in flagChanges || "-=wallEdits" in flagChanges) {
      if (!this._consumeLocalEditEcho("wallEdits", userId)) {
        this._loadWallEdits(scene);
        this.applyVirtualWallChangesLocal();
      }
    }

    if ("lightEdits" in flagChanges || "-=lightEdits" in flagChanges) {
      if (!this._consumeLocalEditEcho("lightEdits", userId)) {
        this._loadLightEdits(scene);
        this.applyVirtualLightChangesLocal();
      }
    }

    if ("soundEdits" in flagChanges || "-=soundEdits" in flagChanges) {
      if (!this._consumeLocalEditEcho("soundEdits", userId)) {
        this._loadSoundEdits(scene);
        this.applyVirtualSoundChangesLocal();
      }
    }

    if ("tileEdits" in flagChanges || "-=tileEdits" in flagChanges) {
      if (!this._consumeLocalEditEcho("tileEdits", userId)) {
        this._loadTileEdits(scene);
        this.applyVirtualTileChangesLocal();
      }
    }

    if ("-=doorStates" in flagChanges || flagChanges.doorStates === null || isForcedDel(flagChanges.doorStates)) {
      const prevKeys = Array.from(this.doorStates.keys());
      let anyDoorChanged = false;
      for (const dKey of prevKeys) {
        this._clearClosingDoorTimer?.(dKey);
        const info = this._resolveDoorByKey(dKey);
        if (info && this._applyDoorStateLocal(info, info.defaultDs, { playSound: false, deferRefresh: true, skipDeferRebake: true })) {
          anyDoorChanged = true;
        }
        this._clearClosingDoorTimer?.(dKey);
      }
      this.doorStates.clear();
      this.openDoors.clear();
      this._restoreDoorStates(scene);
      if (anyDoorChanged) {
        this.updateSimAndLightBubbles(false);
        canvas.perception?.update({
          initializeVision: true,
          initializeLighting: true,
          initializeSounds: true,
          refreshLightSources: true,
          refreshLighting: true,
          refreshVision: true
        });
      }
    } else if (flagChanges.doorStates && typeof flagChanges.doorStates === "object") {
      const entries = Object.entries(flagChanges.doorStates);
      const batchMode = entries.length > 1;
      let anyDoorChanged = false;
      for (const [rawKey, rawVal] of entries) {
        if (rawKey.startsWith("-=") || rawVal === null || isForcedDel(rawVal)) {
          const dKey = rawKey.startsWith("-=") ? rawKey.slice(2) : rawKey;
          this._clearClosingDoorTimer?.(dKey);
          const info = this._resolveDoorByKey(dKey);
          if (info && this._applyDoorStateLocal(info, info.defaultDs, { playSound: false, deferRefresh: batchMode, skipDeferRebake: true })) {
            anyDoorChanged = true;
          }
          this._clearClosingDoorTimer?.(dKey);
          this.doorStates.delete(dKey);
          this.openDoors.delete(dKey);
          if (!batchMode && anyDoorChanged) this.updateSimAndLightBubbles(false);
        } else {
          if (this._pendingDoorCommits?.has?.(rawKey)) continue;
          const info = this._resolveDoorByKey(rawKey);
          if (info) {
            if (this._applyDoorStateLocal(info, rawVal, { playSound: !batchMode, deferRefresh: batchMode })) {
              anyDoorChanged = true;
            }
          } else {
            this.doorStates.set(rawKey, this._normalizeDoorState(rawVal, 0));
          }
        }
      }
      if (batchMode && anyDoorChanged) {
        this.updateSimAndLightBubbles(false);
        canvas.perception?.update({
          initializeVision: true,
          initializeLighting: true,
          initializeSounds: true,
          refreshLightSources: true,
          refreshLighting: true,
          refreshVision: true
        });
      }
    }

    if ("chunkedFog" in flagChanges || "-=chunkedFog" in flagChanges) {
      this.fogManager.mount(scene);
    } else {
      if ("sharedFog" in flagChanges || "-=sharedFog" in flagChanges) {
        this.fogManager.onSceneFogFlagsChanged(scene, isForcedDel(flagChanges.sharedFog) ? null : (flagChanges.sharedFog ?? null), userId);
      }
      if (flagChanges.fogResetAt && typeof flagChanges.fogResetAt === "object" && !isForcedDel(flagChanges.fogResetAt)) {
        this.fogManager.onSceneFogResetChanged(scene, flagChanges.fogResetAt);
      }
      if (flagChanges.fogBrush && typeof flagChanges.fogBrush === "object" && !isForcedDel(flagChanges.fogBrush)) {
        this.fogManager.onSceneFogBrushChanged(scene, flagChanges.fogBrush);
      }
    }

    if ("virtualizeTokens" in flagChanges || "-=virtualizeTokens" in flagChanges) {
      this.tokenStreamer.mount(scene);
      this.tokenStreamer.scheduleSync(this.getViewportWorldRect(0.28), true);
    }
  },

  /**
   * Collect and serialize native Foundry TileDocuments, WallDocuments, AmbientLightDocuments (non-negative),
   * and AmbientSoundDocuments belonging to a Level into Boundless spatial sectors via unified `spatial-codec.mjs`.
   */
  collectLevelSpatialData(scene, level, { simGrid = null, excludeTileIds = null } = {}) {
    const levelId = level.id;
    const baseElev = getLevelBaseElevation(level);
    const dims = scene.getDimensions?.();
    const worldPx = Math.max(dims?.width || scene.width || 100000, dims?.height || scene.height || 100000);
    const resolvedSimGrid = simGrid || Math.max(4, Math.min(40, Math.ceil(worldPx / 2500)));
    const simSectorPx = Math.ceil(worldPx / resolvedSimGrid);
    const sectors = {};
    const ensureSec = (sx, sy) => {
      const k = `${Math.max(0, Math.min(resolvedSimGrid - 1, sx))}_${Math.max(0, Math.min(resolvedSimGrid - 1, sy))}`;
      return (sectors[k] ??= { w: [], d: [], l: [], t: [], o: [], s: [] });
    };
    const multiLevelScene = (scene.levels?.size || 0) > 1;
    const isDocMultiLevel = (doc) => (doc.levels?.size > 1) || (!doc.levels?.size && multiLevelScene);

    const tiles = [];
    const tileIdsToDelete = [];
    for (const t of scene.tiles) {
      if (excludeTileIds?.has(t.id)) continue;
      if (t.levels?.size && !t.levels.has(levelId)) continue;
      if (!t.texture?.src) continue;
      if (/\.(webm|mp4|m4v|ogv)([?#]|$)/i.test(t.texture.src) || globalThis.foundry?.helpers?.media?.VideoHelper?.hasVideoExtension?.(t.texture.src)) continue;
      const tid = tiles.length;
      const tileSpec = serializeTileDoc(t, { isMultiLevel: isDocMultiLevel(t), defaultElev: baseElev });
      tiles.push(tileSpec);
      tileIdsToDelete.push(t.id);
      indexTileIntoSectors(tileSpec, tid, ensureSec, resolvedSimGrid, simSectorPx);
    }

    const wallIdsToDelete = [];
    for (const w of scene.walls) {
      if (w.levels?.size && !w.levels.has(levelId)) continue;
      const seg = serializeWallDoc(w, { isMultiLevel: isDocMultiLevel(w) });
      const [x1, y1, x2, y2] = seg.c;
      if (seg.door) {
        const sec = ensureSec(Math.floor(((x1 + x2) * 0.5) / simSectorPx), Math.floor(((y1 + y2) * 0.5) / simSectorPx));
        sec.d.push(encodeWallToSector(seg).tuple);
      } else {
        const segLen = Math.hypot(x2 - x1, y2 - y1);
        const parts = segLen > simSectorPx ? Math.ceil(segLen / simSectorPx) : 1;
        for (let pi = 0; pi < parts; pi++) {
          const t0 = pi / parts;
          const t1 = (pi + 1) / parts;
          const ax = pi === 0 ? x1 : Math.round(x1 + (x2 - x1) * t0);
          const ay = pi === 0 ? y1 : Math.round(y1 + (y2 - y1) * t0);
          const bx = pi === parts - 1 ? x2 : Math.round(x1 + (x2 - x1) * t1);
          const by = pi === parts - 1 ? y2 : Math.round(y1 + (y2 - y1) * t1);
          const sec = ensureSec(Math.floor(((ax + bx) * 0.5) / simSectorPx), Math.floor(((ay + by) * 0.5) / simSectorPx));
          const subSeg = parts > 1
            ? { ...seg, c: [ax, ay, bx, by], gid: seg.gid ? `${seg.gid}:${pi}` : undefined }
            : seg;
          sec.w.push(encodeWallToSector(subSeg).tuple);
        }
      }
      wallIdsToDelete.push(w.id);
    }

    const lightIdsToDelete = [];
    for (const l of scene.lights) {
      if (l.levels?.size && !l.levels.has(levelId)) continue;
      if (l.config?.negative || l.vision || (l.config?.priority ?? 0) > 0) continue;
      const sec = ensureSec(Math.floor(l.x / simSectorPx), Math.floor(l.y / simSectorPx));
      const item = serializeLightDoc(l, { isMultiLevel: isDocMultiLevel(l), defaultElev: baseElev + 6 });
      sec.l.push(encodeLightTuple(item));
      lightIdsToDelete.push(l.id);
    }

    const soundIdsToDelete = [];
    for (const snd of (scene.sounds || [])) {
      if (snd.levels?.size && !snd.levels.has(levelId)) continue;
      if (!snd.path) continue;
      const sec = ensureSec(Math.floor(snd.x / simSectorPx), Math.floor(snd.y / simSectorPx));
      const item = serializeSoundDoc(snd, { isMultiLevel: isDocMultiLevel(snd), defaultElev: baseElev + 5 });
      sec.s.push(encodeSoundTuple(item));
      soundIdsToDelete.push(snd.id);
    }

    return {
      worldPx,
      simGrid: resolvedSimGrid,
      simSectorPx,
      tiles,
      sectors,
      tileIdsToDelete,
      wallIdsToDelete,
      lightIdsToDelete,
      soundIdsToDelete
    };
  },

  bakeSceneToPyramid(scene = canvas.scene, options = {}) {
    return bakeSceneToBoundless(this, scene, options);
  },

  bakeEditsToManifest(scene = canvas.scene, options = {}) {
    return bakeSceneEditsToManifest(this, scene, options);
  },

  unbakeScene(scene = canvas.scene, options = {}) {
    return unbakeSceneFromBoundless(this, scene, options);
  },

  clearLightPolyCacheDB(sceneId = null) {
    return this.lightBatch.clearPolyCacheDB(sceneId);
  }
};
