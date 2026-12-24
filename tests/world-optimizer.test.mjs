import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeWorldDocuments,
  recomputeReportStaleness,
  updateReportEntryPin,
  analyzeArchivePacks,
  findExclusiveSceneDependencies,
  estimateDocumentBytes,
  archiveDocumentsToCompendium,
  restoreDocumentsFromArchive,
  pruneOldChatMessages,
  getArchivePackCollectionId,
  getFolderPathNames,
  planAutoArchive,
  runAutoArchive,
  undoLastAutoArchive,
  openOrUnpackArchivedUuid,
  parseWorldArchiveUuid,
  clearArchiveIndexCache,
  buildWorldReferenceGraph,
  getWorldDataRevision,
  toggleDocumentPin,
  SETTING_AUTO_CONFIG,
  SETTING_ACTIVITY_MAP
} from "../scripts/world-optimizer.mjs";

function makeCollection(list) {
  const map = new Map(list.map((d) => [d.id, d]));
  const col = [...list];
  col.get = (id) => map.get(id);
  col.has = (id) => map.has(id);
  col.size = map.size;
  col[Symbol.iterator] = () => map.values();
  col._map = map;
  return col;
}

const DAY_MS = 86_400_000;

test("analyzeWorldDocuments detects full dependency graph, protection reasons, pins, duplicates and staleness", () => {
  const now = 1_750_000_000_000;
  const oldTs = now - 30 * DAY_MS;
  const freshTs = now - 2 * DAY_MS;

  const rootFolder = { id: "f1", name: "Loot", folder: null };
  const subFolder = { id: "f2", name: "Weapons", folder: rootFolder };

  const activeScene = {
    id: "scActive00000001", name: "Glitterheim", active: true, isView: true, navigation: true,
    tokens: [{ actorId: "acOnActive000001" }],
    notes: [],
    _stats: { modifiedTime: freshTs },
    _source: { id: "scActive00000001", name: "Glitterheim", pad: "x".repeat(400) }
  };
  const navScene = {
    id: "scNav00000000002", name: "Hub", active: false, isView: false, navigation: true,
    tokens: [], notes: [],
    _stats: { modifiedTime: oldTs },
    _source: { id: "scNav00000000002", name: "Hub" }
  };
  const idleScene = {
    id: "scIdle0000000003", name: "Old Dungeon", active: false, isView: false, navigation: false,
    tokens: [{ actorId: "acOnIdle00000002" }],
    notes: [{ entryId: "jrOnIdle00000001" }],
    _stats: { modifiedTime: oldTs },
    _source: { id: "scIdle0000000003", name: "Old Dungeon", pad: "x".repeat(900) }
  };

  const pcActor = { id: "acPC000000000001", name: "Sara", type: "character", hasPlayerOwner: false, _stats: { modifiedTime: oldTs }, _source: { id: "acPC000000000001", name: "Sara" } };
  const onActiveActor = { id: "acOnActive000001", name: "Guard", type: "npc", hasPlayerOwner: false, _stats: { modifiedTime: oldTs }, _source: { id: "acOnActive000001", name: "Guard" } };
  const onIdleActor = { id: "acOnIdle00000002", name: "Dungeon Boss", type: "npc", hasPlayerOwner: false, _stats: { modifiedTime: oldTs }, _source: { id: "acOnIdle00000002", name: "Dungeon Boss" } };
  const pinnedActor = { id: "acPinned00000003", name: "Key NPC", type: "npc", hasPlayerOwner: false, flags: { boundless: { keepInWorld: true } }, _stats: { modifiedTime: oldTs }, _source: { id: "acPinned00000003", name: "Key NPC" } };
  const staleNpc = { id: "acStale000000004", name: "Old Bandit", type: "npc", hasPlayerOwner: false, _stats: { modifiedTime: oldTs }, _source: { id: "acStale000000004", name: "Old Bandit", big: "y".repeat(700) } };
  const freshNpc = { id: "acFresh000000005", name: "Fresh Goblin", type: "npc", hasPlayerOwner: false, _stats: { modifiedTime: freshTs }, _source: { id: "acFresh000000005", name: "Fresh Goblin" } };

  const linkedItem = { id: "itLinked00000001", name: "Relic", folder: subFolder, _stats: { modifiedTime: oldTs }, _source: { id: "itLinked00000001", name: "Relic" } };
  const tableItem = { id: "itTable000000002", name: "Sword", folder: null, _stats: { modifiedTime: oldTs }, _source: { id: "itTable000000002", name: "Sword" } };
  const dupItem = { id: "itDup00000000003", name: "Sword", folder: null, _stats: { modifiedTime: oldTs }, _source: { id: "itDup00000000003", name: "Sword" } };

  const noteJournal = {
    id: "jrOnIdle00000001", name: "Map Note",
    _stats: { modifiedTime: oldTs },
    _source: { id: "jrOnIdle00000001", name: "Map Note", text: "See @UUID[Item.itLinked00000001]{Relic}" }
  };
  const freeJournal = { id: "jrFree0000000002", name: "Old Lore", _stats: { modifiedTime: oldTs }, _source: { id: "jrFree0000000002", name: "Old Lore" } };

  const lootTable = {
    id: "tbLoot0000000001", name: "Loot Table",
    results: [{ documentUuid: "Item.itTable000000002" }],
    _stats: { modifiedTime: oldTs },
    _source: { id: "tbLoot0000000001", name: "Loot Table", results: [{ documentUuid: "Item.itTable000000002" }] }
  };

  assert.deepEqual(getFolderPathNames(linkedItem), ["Loot", "Weapons"]);

  const gameObj = {
    scenes: makeCollection([activeScene, navScene, idleScene]),
    actors: makeCollection([pcActor, onActiveActor, onIdleActor, pinnedActor, staleNpc, freshNpc]),
    items: makeCollection([linkedItem, tableItem, dupItem]),
    journal: makeCollection([noteJournal, freeJournal]),
    tables: makeCollection([lootTable]),
    messages: makeCollection([]),
    combats: [],
    users: []
  };
  gameObj.scenes.active = activeScene;

  const canvasObj = {
    scene: activeScene,
    tokens: { placeables: [{ actor: onActiveActor }] }
  };

  const report = analyzeWorldDocuments(gameObj, canvasObj, { now });
  const sceneCat = report.categories.find((c) => c.type === "Scene");
  const actorCat = report.categories.find((c) => c.type === "Actor");
  const itemCat = report.categories.find((c) => c.type === "Item");
  const journalCat = report.categories.find((c) => c.type === "JournalEntry");

  // Scenes: active + navigation protected, idle safe & stale
  assert.equal(sceneCat.entries.find((e) => e.id === activeScene.id).reasonCode, "active");
  assert.equal(sceneCat.entries.find((e) => e.id === navScene.id).reasonCode, "navigation");
  assert.equal(sceneCat.entries.find((e) => e.id === idleScene.id).protected, false);
  assert.equal(sceneCat.entries.find((e) => e.id === idleScene.id).isStale, true);

  // Actors: character type, token on active OR inactive scene, pinned -> all protected
  assert.equal(actorCat.entries.find((e) => e.id === pcActor.id).reasonCode, "player");
  assert.equal(actorCat.entries.find((e) => e.id === onActiveActor.id).reasonCode, "onScene");
  assert.equal(actorCat.entries.find((e) => e.id === onIdleActor.id).reasonCode, "onScene");
  assert.equal(actorCat.entries.find((e) => e.id === pinnedActor.id).reasonCode, "pinned");
  assert.equal(actorCat.entries.find((e) => e.id === staleNpc.id).protected, false);
  assert.equal(actorCat.entries.find((e) => e.id === staleNpc.id).isStale, true);
  assert.equal(actorCat.entries.find((e) => e.id === freshNpc.id).protected, false);
  assert.equal(actorCat.entries.find((e) => e.id === freshNpc.id).isStale, false);

  // Items: referenced by @UUID or RollTable result -> protected; duplicate flagged
  assert.equal(itemCat.entries.find((e) => e.id === linkedItem.id).reasonCode, "referenced");
  assert.equal(itemCat.entries.find((e) => e.id === tableItem.id).reasonCode, "referenced");
  assert.equal(itemCat.entries.find((e) => e.id === dupItem.id).protected, false);
  assert.equal(itemCat.entries.find((e) => e.id === dupItem.id).isDuplicate, true);

  // Journals: Note on idle scene protected, free journal safe
  assert.equal(journalCat.entries.find((e) => e.id === noteJournal.id).reasonCode, "onScene");
  assert.equal(journalCat.entries.find((e) => e.id === freeJournal.id).protected, false);
});

function createMockWorldEnv() {
  const stores = {
    Scene: new Map(),
    Actor: new Map(),
    Item: new Map(),
    JournalEntry: new Map(),
    RollTable: new Map()
  };
  const packStores = {
    Scene: new Map(),
    Actor: new Map(),
    Item: new Map(),
    JournalEntry: new Map(),
    RollTable: new Map()
  };
  const worldFolders = [];
  const packFolders = new Map();
  const packsMap = new Map();
  const settingsMap = new Map();
  const openedSheets = [];
  const viewedScenes = [];

  const makeDoc = (docType, raw) => {
    const data = structuredClone(raw);
    const id = data._id || data.id;
    data._id = id;
    const doc = {
      id,
      _id: id,
      documentName: docType,
      name: data.name || id,
      type: data.type,
      active: Boolean(data.active),
      isView: Boolean(data.isView),
      navigation: Boolean(data.navigation),
      hasPlayerOwner: Boolean(data.hasPlayerOwner),
      tokens: data.tokens || [],
      notes: data.notes || [],
      journal: data.journal || null,
      results: data.results || [],
      folder: worldFolders.find((f) => f.id === data.folder) || null,
      flags: data.flags || {},
      _stats: data._stats || {},
      _source: data,
      sheet: { render: (opts) => { openedSheets.push({ docType, id, pack: null, opts }); } },
      async view() { viewedScenes.push(id); },
      toObject() {
        return structuredClone({
          ...this._source,
          _id: this.id,
          name: this.name,
          folder: this.folder?.id ?? null,
          flags: this.flags
        });
      }
    };
    return doc;
  };

  const makePack = (docType) => {
    const colId = getArchivePackCollectionId(docType);
    const pStore = packStores[docType];
    if (!packFolders.has(colId)) packFolders.set(colId, []);
    const packObj = {
      collection: colId,
      locked: true,
      folders: packFolders.get(colId),
      async configure(cfg) { if ("locked" in cfg) this.locked = cfg.locked; },
      async getIndex() { return Array.from(pStore.values()).map((d) => ({ _id: d._id, name: d.name, ownership: d.ownership })); },
      async getDocument(id) {
        const raw = pStore.get(id);
        if (!raw) return null;
        return {
          id: raw._id,
          _id: raw._id,
          pack: colId,
          name: raw.name,
          ownership: raw.ownership,
          _source: raw,
          sheet: { render: (opts) => { openedSheets.push({ docType, id: raw._id, pack: colId, opts }); } },
          toObject: () => structuredClone(raw)
        };
      }
    };
    packsMap.set(colId, packObj);
    return packObj;
  };

  let folderSeq = 1;
  const FakeFolder = {
    async create(data, opts = {}) {
      const f = { id: `f_${folderSeq++}`, ...data };
      if (opts.pack) {
        const list = packFolders.get(opts.pack) || [];
        list.push(f);
        packFolders.set(opts.pack, list);
      } else {
        worldFolders.push(f);
      }
      return f;
    }
  };

  const makeDocClass = (docType) => ({
    async createDocuments(list, opts = {}) {
      const created = [];
      for (const raw of list) {
        const id = raw._id || `gen_${Math.random().toString(36).slice(2, 10)}`;
        const copy = structuredClone({ ...raw, _id: id });
        if (opts.pack) {
          packStores[docType].set(id, copy);
        } else {
          stores[docType].set(id, makeDoc(docType, copy));
        }
        created.push({ id });
      }
      return created;
    },
    async deleteDocuments(ids, opts = {}) {
      for (const id of ids) {
        if (opts.pack) packStores[docType].delete(id);
        else stores[docType].delete(id);
      }
    }
  });

  const makeLiveCol = (docType) => ({
    get: (id) => stores[docType].get(id),
    has: (id) => stores[docType].has(id),
    get size() { return stores[docType].size; },
    [Symbol.iterator]: () => stores[docType].values()
  });

  const configObj = {
    Folder: { documentClass: FakeFolder },
    Scene: { documentClass: makeDocClass("Scene") },
    Actor: { documentClass: makeDocClass("Actor") },
    Item: { documentClass: makeDocClass("Item") },
    JournalEntry: { documentClass: makeDocClass("JournalEntry") },
    RollTable: { documentClass: makeDocClass("RollTable") }
  };

  const foundryObj = {
    createdCompendiums: [],
    documents: {
      collections: {
        CompendiumCollection: {
          async createCompendium(cfg) {
            foundryObj.createdCompendiums.push(cfg);
            return makePack(cfg.type);
          }
        }
      }
    }
  };

  const gameObj = {
    user: { id: "gm1", isGM: true },
    users: [{ id: "gm1", isGM: true }],
    scenes: makeLiveCol("Scene"),
    actors: makeLiveCol("Actor"),
    items: makeLiveCol("Item"),
    journal: makeLiveCol("JournalEntry"),
    tables: makeLiveCol("RollTable"),
    messages: makeCollection([]),
    combats: [],
    folders: worldFolders,
    packs: packsMap,
    i18n: { has: () => false, localize: (k) => k, format: (k) => k },
    settings: {
      get: (_m, k) => settingsMap.get(k),
      set: async (_m, k, v) => { settingsMap.set(k, structuredClone(v)); }
    }
  };

  return { stores, packStores, worldFolders, packsMap, settingsMap, openedSheets, viewedScenes, makeDoc, configObj, foundryObj, gameObj };
}

test("cascading scene archive bundles exclusive actors/journals and cascade restore brings them back cleanly", async () => {
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;

  const env = createMockWorldEnv();
  const rootFolder = { id: "wf1", name: "Dungeons", type: "Actor", folder: null };
  env.worldFolders.push(rootFolder);

  const oldTs = Date.now() - 40 * DAY_MS;

  env.stores.Scene.set("scActive00000001", env.makeDoc("Scene", {
    _id: "scActive00000001", name: "Town", active: true, isView: true,
    tokens: [{ actorId: "acShared00000001" }, { actorId: "acHero0000000001" }]
  }));
  env.stores.Scene.set("scCrypt000000002", env.makeDoc("Scene", {
    _id: "scCrypt000000002", name: "Old Crypt", active: false, isView: false,
    tokens: [{ actorId: "acExcl0000000001" }, { actorId: "acShared00000001" }, { actorId: "acHero0000000001" }],
    notes: [{ entryId: "jrExcl0000000001" }],
    _stats: { modifiedTime: oldTs }
  }));

  env.stores.Actor.set("acExcl0000000001", env.makeDoc("Actor", { _id: "acExcl0000000001", name: "Crypt Lich", type: "npc", folder: "wf1", _stats: { modifiedTime: oldTs } }));
  env.stores.Actor.set("acShared00000001", env.makeDoc("Actor", { _id: "acShared00000001", name: "Town Guard", type: "npc", _stats: { modifiedTime: oldTs } }));
  env.stores.Actor.set("acHero0000000001", env.makeDoc("Actor", { _id: "acHero0000000001", name: "Hero", type: "character", hasPlayerOwner: true, _stats: { modifiedTime: oldTs } }));
  env.stores.JournalEntry.set("jrExcl0000000001", env.makeDoc("JournalEntry", { _id: "jrExcl0000000001", name: "Crypt Notes", _stats: { modifiedTime: oldTs } }));

  globalThis.CONFIG = env.configObj;
  globalThis.foundry = env.foundryObj;
  globalThis.game = env.gameObj;
  globalThis.canvas = { scene: env.stores.Scene.get("scActive00000001"), tokens: { placeables: [] } };
  clearArchiveIndexCache();

  try {
    const res = await archiveDocumentsToCompendium("Scene", ["scCrypt000000002"], { cascadeSceneDeps: true });
    assert.deepEqual(res.archivedIds, ["scCrypt000000002"]);
    assert.deepEqual(res.cascaded.Actor, ["acExcl0000000001"]);
    assert.deepEqual(res.cascaded.JournalEntry, ["jrExcl0000000001"]);

    // Exclusive deps moved to archive, shared & player actors kept in world
    assert.equal(env.stores.Scene.has("scCrypt000000002"), false);
    assert.equal(env.stores.Actor.has("acExcl0000000001"), false);
    assert.equal(env.stores.JournalEntry.has("jrExcl0000000001"), false);
    assert.equal(env.stores.Actor.has("acShared00000001"), true);
    assert.equal(env.stores.Actor.has("acHero0000000001"), true);

    // Restoring the scene auto-restores its exclusive Actor and JournalEntry first
    const restored = await restoreDocumentsFromArchive("Scene", ["scCrypt000000002"], { cascadeSceneDeps: true });
    assert.deepEqual(restored.restoredIds, ["scCrypt000000002"]);
    assert.deepEqual(restored.cascadedRestored.Actor, ["acExcl0000000001"]);
    assert.deepEqual(restored.cascadedRestored.JournalEntry, ["jrExcl0000000001"]);
    assert.equal(env.stores.Scene.has("scCrypt000000002"), true);
    assert.equal(env.stores.Actor.has("acExcl0000000001"), true);
    assert.equal(env.stores.Actor.get("acExcl0000000001").folder?.name, "Dungeons");
    assert.equal(env.stores.JournalEntry.has("jrExcl0000000001"), true);
  } finally {
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
  }
});

test("runAutoArchive archives stale unprotected docs and undoLastAutoArchive restores the batch", async () => {
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;

  const env = createMockWorldEnv();
  const oldTs = Date.now() - 25 * DAY_MS;
  const freshTs = Date.now() - 1 * DAY_MS;

  env.stores.Item.set("itOld00000000001", env.makeDoc("Item", { _id: "itOld00000000001", name: "Old Potion", _stats: { modifiedTime: oldTs } }));
  env.stores.Item.set("itFresh000000002", env.makeDoc("Item", { _id: "itFresh000000002", name: "Fresh Potion", _stats: { modifiedTime: freshTs } }));
  env.stores.Item.set("itPinned00000003", env.makeDoc("Item", { _id: "itPinned00000003", name: "Pinned Key", flags: { boundless: { keepInWorld: true } }, _stats: { modifiedTime: oldTs } }));

  env.settingsMap.set(SETTING_AUTO_CONFIG, {
    autoPackMode: "auto",
    autoPackDays: 14,
    autoUnpackEnabled: true,
    cascadeSceneDeps: true,
    autoPackTypes: { Scene: true, Actor: true, Item: true, JournalEntry: true, RollTable: true }
  });
  env.settingsMap.set(SETTING_ACTIVITY_MAP, {});

  globalThis.CONFIG = env.configObj;
  globalThis.foundry = env.foundryObj;
  globalThis.game = env.gameObj;
  globalThis.canvas = { scene: null, tokens: { placeables: [] } };
  clearArchiveIndexCache();

  try {
    const report = analyzeWorldDocuments(env.gameObj, globalThis.canvas);
    const plan = planAutoArchive(report);
    assert.deepEqual(plan.byType.Item, ["itOld00000000001"]);

    const runRes = await runAutoArchive({ force: false });
    assert.equal(runRes.skipped, false);
    assert.equal(runRes.totalMoved, 1);
    assert.equal(env.stores.Item.has("itOld00000000001"), false);
    assert.equal(env.stores.Item.has("itFresh000000002"), true);
    assert.equal(env.stores.Item.has("itPinned00000003"), true);

    // Undo restores the archived batch
    const undoRes = await undoLastAutoArchive();
    assert.equal(undoRes.restoredCount, 1);
    assert.equal(env.stores.Item.has("itOld00000000001"), true);
    assert.equal(env.settingsMap.get(SETTING_AUTO_CONFIG).lastAutoPackBatch, null);
  } finally {
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
  }
});

test("openOrUnpackArchivedUuid seamlessly unpacks for GM and opens read-only from pack for players", async () => {
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;

  const env = createMockWorldEnv();
  env.stores.Item.set("itArch0000000001", env.makeDoc("Item", { _id: "itArch0000000001", name: "Ancient Scroll", ownership: { default: 1 } }));
  env.stores.Scene.set("scArch0000000002", env.makeDoc("Scene", { _id: "scArch0000000002", name: "Secret Vault", ownership: { default: 0 } }));
  env.settingsMap.set(SETTING_AUTO_CONFIG, { autoUnpackEnabled: true });

  globalThis.CONFIG = env.configObj;
  globalThis.foundry = env.foundryObj;
  globalThis.game = env.gameObj;
  clearArchiveIndexCache();

  try {
    assert.deepEqual(parseWorldArchiveUuid("Item.itArch0000000001"), { docType: "Item", id: "itArch0000000001", embedded: null });
    assert.equal(parseWorldArchiveUuid("Compendium.world.x.Item.abc"), null);

    await archiveDocumentsToCompendium("Item", ["itArch0000000001"]);
    await archiveDocumentsToCompendium("Scene", ["scArch0000000002"]);
    assert.deepEqual(
      env.foundryObj.createdCompendiums[0]?.ownership,
      { PLAYER: "NONE", ASSISTANT: "OWNER" },
      "archive compendiums must default to PLAYER: NONE so GM secrets never leak in sidebar"
    );

    // Player clicks archived item with LIMITED permission -> opens from pack without mutating world
    env.gameObj.user.isGM = false;
    await openOrUnpackArchivedUuid("Item.itArch0000000001");
    assert.equal(env.stores.Item.has("itArch0000000001"), false);
    assert.equal(env.openedSheets.length, 1);
    assert.equal(env.openedSheets[0].pack, getArchivePackCollectionId("Item"));

    // Player clicks archived scene with NONE permission -> blocked (no leak)
    const blocked = await openOrUnpackArchivedUuid("Scene.scArch0000000002");
    assert.equal(blocked, null);
    assert.equal(env.openedSheets.length, 1);

    // GM clicks archived item -> auto-unpacks into world and opens sheet
    env.gameObj.user.isGM = true;
    await openOrUnpackArchivedUuid("Item.itArch0000000001");
    assert.equal(env.stores.Item.has("itArch0000000001"), true);
    assert.equal(env.openedSheets.length, 2);
    assert.equal(env.openedSheets[1].pack, null);

    // GM clicks archived scene -> auto-unpacks into world and views scene
    await openOrUnpackArchivedUuid("Scene.scArch0000000002");
    assert.equal(env.stores.Scene.has("scArch0000000002"), true);
    assert.deepEqual(env.viewedScenes, ["scArch0000000002"]);
  } finally {
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
  }
});

test("pruneOldChatMessages keeps the newest N messages sorted by timestamp", async () => {
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const deleted = [];
  globalThis.CONFIG = {
    ChatMessage: {
      documentClass: {
        async deleteDocuments(ids) { deleted.push(...ids); }
      }
    }
  };
  globalThis.game = {
    messages: [
      { id: "m3", timestamp: 300 },
      { id: "m1", timestamp: 100 },
      { id: "m4", timestamp: 400 },
      { id: "m2", timestamp: 200 }
    ]
  };
  try {
    const res = await pruneOldChatMessages(2);
    assert.equal(res.deleted, 2);
    assert.equal(res.kept, 2);
    assert.deepEqual(deleted, ["m1", "m2"]);
  } finally {
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
  }
});

test("recomputeReportStaleness, updateReportEntryPin, prebuilt graph reuse, and searchText stay consistent", () => {
  const now = 1_750_000_000_000;
  const old20 = now - 20 * DAY_MS;
  const old5 = now - 5 * DAY_MS;
  const folder = { id: "f1", name: "Vault", folder: null };

  const idleScene = {
    id: "scIdle0000000010", name: "Old Keep", active: false, isView: false, navigation: false,
    tokens: [{ actorId: "acExcl0000000010" }], notes: [],
    _stats: { modifiedTime: old20 },
    _source: { id: "scIdle0000000010", name: "Old Keep" }
  };
  const exclActor = {
    id: "acExcl0000000010", name: "Keep Warden", type: "npc", hasPlayerOwner: false,
    _stats: { modifiedTime: old20 },
    _source: { id: "acExcl0000000010", name: "Keep Warden" }
  };
  const itemA = {
    id: "itA0000000000001", name: "Rusty Key", folder, flags: {},
    _stats: { modifiedTime: old20 },
    _source: { id: "itA0000000000001", name: "Rusty Key", extra: "z".repeat(120) }
  };
  const itemB = {
    id: "itB0000000000002", name: "Fresh Apple", folder: null, flags: {},
    _stats: { modifiedTime: old5 },
    _source: { id: "itB0000000000002", name: "Fresh Apple" }
  };

  const gameObj = {
    scenes: makeCollection([idleScene]),
    actors: makeCollection([exclActor]),
    items: makeCollection([itemA, itemB]),
    journal: makeCollection([]),
    tables: makeCollection([]),
    messages: makeCollection([]),
    combats: [],
    users: []
  };
  const canvasObj = { scene: null, tokens: { placeables: [] } };

  const report = analyzeWorldDocuments(gameObj, canvasObj, { now, config: { autoPackDays: 14, cascadeSceneDeps: true, autoPackTypes: { Scene: true, Actor: true, Item: true, JournalEntry: true, RollTable: true } } });
  const itemCat = report.categories.find((c) => c.type === "Item");
  const entryA = itemCat.entries.find((e) => e.id === itemA.id);
  const entryB = itemCat.entries.find((e) => e.id === itemB.id);

  // Single-pass byte size matches estimateDocumentBytes and searchText includes folder
  assert.equal(entryA.bytes, estimateDocumentBytes(itemA));
  assert.equal(entryA.searchText.includes("vault"), true);
  assert.equal(entryA.searchText.includes("rusty key"), true);
  assert.equal(entryA.isStale, true);
  assert.equal(entryB.isStale, false);

  // Changing threshold via recomputeReportStaleness updates staleness in-place
  recomputeReportStaleness(report, { autoPackDays: 3 });
  assert.equal(entryA.isStale, true);
  assert.equal(entryB.isStale, true);
  assert.equal(itemCat.staleCount, 2);

  recomputeReportStaleness(report, { autoPackDays: 30 });
  assert.equal(entryA.isStale, false);
  assert.equal(entryB.isStale, false);
  assert.equal(itemCat.staleCount, 0);

  // Pinning itemA in-place updates protection & archivableBytes
  recomputeReportStaleness(report, { autoPackDays: 14 });
  const archBytesBefore = report.archivableBytes;
  itemA.flags.boundless = { keepInWorld: true };
  const updated = updateReportEntryPin(report, "Item", itemA.id, { gameObj, canvasObj, config: { autoPackDays: 14 } });
  assert.equal(updated.pinned, true);
  assert.equal(updated.protected, true);
  assert.equal(updated.reasonCode, "pinned");
  assert.equal(updated.isStale, false);
  assert.equal(report.archivableBytes, archBytesBefore - entryA.bytes);

  // Unpinning restores unprotected & stale state
  delete itemA.flags.boundless;
  updateReportEntryPin(report, "Item", itemA.id, { gameObj, canvasObj, config: { autoPackDays: 14 } });
  assert.equal(entryA.pinned, false);
  assert.equal(entryA.protected, false);
  assert.equal(entryA.isStale, true);
  assert.equal(report.archivableBytes, archBytesBefore);

  // Prebuilt graph reuse gives identical exclusive scene dependencies
  const depsFresh = findExclusiveSceneDependencies([idleScene.id], gameObj, canvasObj);
  const depsCached = findExclusiveSceneDependencies([idleScene.id], gameObj, canvasObj, report.graph);
  assert.deepEqual(depsCached, depsFresh);
  assert.deepEqual(depsCached.Actor, [exclActor.id]);
});

test("analyzeArchivePacks loads packs in parallel and populates searchText", async () => {
  const env = createMockWorldEnv();
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  globalThis.game = env.gameObj;
  globalThis.CONFIG = env.configObj;
  globalThis.foundry = env.foundryObj;
  clearArchiveIndexCache();

  try {
    env.stores.Item.set("itArchPar0000001", env.makeDoc("Item", { _id: "itArchPar0000001", name: "Silver Dagger" }));
    await archiveDocumentsToCompendium("Item", ["itArchPar0000001"]);
    const arch = await analyzeArchivePacks(env.gameObj);
    assert.equal(arch.totalArchived, 1);
    const itemCat = arch.categories.find((c) => c.type === "Item");
    assert.equal(itemCat.entries.length, 1);
    assert.equal(itemCat.entries[0].searchText, "silver dagger");
  } finally {
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
  }
});

test("archiveDocumentsToCompendium enforces full protection for Actors/Items and tracks world data revision", async () => {
  const env = createMockWorldEnv();
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;

  env.stores.Actor.set("acPcProtect00001", env.makeDoc("Actor", { _id: "acPcProtect00001", name: "Hero", type: "character", hasPlayerOwner: true }));
  env.stores.Actor.set("acSafeNpc0000002", env.makeDoc("Actor", { _id: "acSafeNpc0000002", name: "Free Goblin", type: "npc" }));
  env.stores.Item.set("itRefProtect0001", env.makeDoc("Item", { _id: "itRefProtect0001", name: "Quest Key" }));
  env.stores.JournalEntry.set("jrHolder00000001", env.makeDoc("JournalEntry", {
    _id: "jrHolder00000001",
    name: "Quest Log",
    text: "Use @UUID[Item.itRefProtect0001]{Quest Key} and @UUID[Compendium.dnd5e.items.Item.compend000000001]{SRD} and @UUID[JournalEntry.jrPageTarget0001.JournalEntryPage.pg00000000000001]{Page}"
  }));
  env.stores.JournalEntry.set("jrPageTarget0001", env.makeDoc("JournalEntry", { _id: "jrPageTarget0001", name: "Nested Target" }));
  env.stores.Scene.set("scSizeTest000001", env.makeDoc("Scene", { _id: "scSizeTest000001", name: "Arena", pad: "a".repeat(200) }));

  globalThis.game = env.gameObj;
  globalThis.CONFIG = env.configObj;
  globalThis.foundry = env.foundryObj;
  globalThis.canvas = { scene: null, tokens: { placeables: [] } };
  clearArchiveIndexCache();

  try {
    const graph = buildWorldReferenceGraph(env.gameObj, globalThis.canvas);
    assert.equal(graph.uuidRefs.has("Item.itRefProtect0001"), true);
    assert.equal(graph.uuidRefs.has("JournalEntry.jrPageTarget0001"), true);
    assert.equal(graph.uuidRefs.has("Item.compend000000001"), false);
    assert.equal(graph.byteSizes.get("Scene.scSizeTest000001"), estimateDocumentBytes(env.stores.Scene.get("scSizeTest000001")));

    const revBefore = getWorldDataRevision();
    const actorRes = await archiveDocumentsToCompendium("Actor", ["acPcProtect00001", "acSafeNpc0000002"]);
    assert.deepEqual(actorRes.archivedIds, ["acSafeNpc0000002"]);
    assert.deepEqual(actorRes.skippedIds, ["acPcProtect00001"]);
    assert.equal(env.stores.Actor.has("acPcProtect00001"), true);
    assert.equal(env.stores.Actor.has("acSafeNpc0000002"), false);
    assert.ok(getWorldDataRevision() > revBefore);

    const itemRes = await archiveDocumentsToCompendium("Item", ["itRefProtect0001"]);
    assert.deepEqual(itemRes.archivedIds, []);
    assert.deepEqual(itemRes.skippedIds, ["itRefProtect0001"]);
    assert.equal(env.stores.Item.has("itRefProtect0001"), true);

    const revBeforeRestore = getWorldDataRevision();
    await restoreDocumentsFromArchive("Actor", ["acSafeNpc0000002"]);
    assert.ok(getWorldDataRevision() > revBeforeRestore);

    const revBeforePin = getWorldDataRevision();
    const safeActor = env.stores.Actor.get("acSafeNpc0000002");
    safeActor.setFlag = async (mod, key, val) => { safeActor.flags[mod] = { ...(safeActor.flags[mod] || {}), [key]: val }; };
    await toggleDocumentPin("Actor", "acSafeNpc0000002");
    assert.ok(getWorldDataRevision() > revBeforePin);
  } finally {
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
  }
});

test("openOrUnpackArchivedUuid honors forceUnpack even when autoUnpackEnabled is false", async () => {
  const env = createMockWorldEnv();
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;

  env.stores.Item.set("itManualUnpack01", env.makeDoc("Item", { _id: "itManualUnpack01", name: "Manual Relic" }));
  env.settingsMap.set(SETTING_AUTO_CONFIG, { autoUnpackEnabled: false });

  globalThis.game = env.gameObj;
  globalThis.CONFIG = env.configObj;
  globalThis.foundry = env.foundryObj;
  clearArchiveIndexCache();

  try {
    await archiveDocumentsToCompendium("Item", ["itManualUnpack01"]);
    assert.equal(env.stores.Item.has("itManualUnpack01"), false);

    // Without forceUnpack: respects autoUnpackEnabled=false and opens read-only from pack
    await openOrUnpackArchivedUuid("Item.itManualUnpack01");
    assert.equal(env.stores.Item.has("itManualUnpack01"), false);
    assert.equal(env.openedSheets.at(-1).pack, getArchivePackCollectionId("Item"));

    // With forceUnpack=true (Archive UI button): unpacks into world and opens world sheet
    await openOrUnpackArchivedUuid("Item.itManualUnpack01", { forceUnpack: true });
    assert.equal(env.stores.Item.has("itManualUnpack01"), true);
    assert.equal(env.openedSheets.at(-1).pack, null);
  } finally {
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
  }
});

test("runAutoArchive and undoLastAutoArchive report monotonic combined progress across multiple types", async () => {
  const env = createMockWorldEnv();
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const prevFoundry = globalThis.foundry;
  const prevCanvas = globalThis.canvas;

  const oldTs = Date.now() - 30 * DAY_MS;
  env.stores.Actor.set("acProg0000000001", env.makeDoc("Actor", { _id: "acProg0000000001", name: "Stale NPC", type: "npc", _stats: { modifiedTime: oldTs } }));
  env.stores.Item.set("itProg0000000001", env.makeDoc("Item", { _id: "itProg0000000001", name: "Stale Sword", _stats: { modifiedTime: oldTs } }));
  env.stores.Item.set("itProg0000000002", env.makeDoc("Item", { _id: "itProg0000000002", name: "Stale Shield", _stats: { modifiedTime: oldTs } }));
  env.settingsMap.set(SETTING_AUTO_CONFIG, {
    autoPackMode: "auto",
    autoPackDays: 14,
    autoUnpackEnabled: true,
    cascadeSceneDeps: true,
    autoPackTypes: { Scene: true, Actor: true, Item: true, JournalEntry: true, RollTable: true }
  });
  env.settingsMap.set(SETTING_ACTIVITY_MAP, {});

  globalThis.game = env.gameObj;
  globalThis.CONFIG = env.configObj;
  globalThis.foundry = env.foundryObj;
  globalThis.canvas = { scene: null, tokens: { placeables: [] } };
  clearArchiveIndexCache();

  try {
    const archiveSteps = [];
    const runRes = await runAutoArchive({ force: true, onProgress: (done, total) => archiveSteps.push([done, total]) });
    assert.equal(runRes.totalMoved, 3);
    assert.deepEqual(archiveSteps, [[1, 3], [3, 3]]);

    const undoSteps = [];
    const undoRes = await undoLastAutoArchive({ onProgress: (done, total) => undoSteps.push([done, total]) });
    assert.equal(undoRes.restoredCount, 3);
    assert.deepEqual(undoSteps, [[1, 3], [3, 3]]);
  } finally {
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
    globalThis.foundry = prevFoundry;
    globalThis.canvas = prevCanvas;
  }
});
