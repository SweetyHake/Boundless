import { MODULE_ID, escapeHtml } from "./utils.mjs";
import {
  WORLD_OPTIMIZER_CATEGORIES,
  SETTING_AUTO_CONFIG,
  SETTING_ACTIVITY_MAP,
  DEFAULT_AUTOMATION_CONFIG,
  getWorldDataRevision,
  markWorldDataDirty,
  loc,
  locFmt,
  localizeCategoryLabel,
  getArchivePackName,
  getArchivePackCollectionId,
  formatByteSize,
  estimateDocumentBytes,
  getFolderPathNames,
  getAutomationConfig,
  saveAutomationConfig,
  getActivityMap,
  recordDocumentActivity,
  getDocumentLastActiveMs,
  isDocumentPinned,
  toggleDocumentPin,
  buildWorldReferenceGraph,
  isSceneProtected,
  getProtectionReason,
  collectProtectedActorSets,
  isActorProtected,
  analyzeWorldDocuments,
  recomputeReportStaleness,
  updateReportEntryPin,
  analyzeArchivePacks,
  findExclusiveSceneDependencies,
  archiveDocumentsToCompendium,
  restoreDocumentsFromArchive,
  pruneOldChatMessages,
  planAutoArchive,
  runAutoArchive,
  undoLastAutoArchive,
  parseWorldArchiveUuid,
  openOrUnpackArchivedUuid,
  refreshArchiveIndexCache,
  warmArchiveIndexCache,
  clearArchiveIndexCache,
  getArchiveIndexEntry,
  installAutoUnpackEngine,
  installActivityTracker,
  scheduleAutoArchiveCheck
} from "./world-optimizer-core.mjs";

export {
  WORLD_OPTIMIZER_CATEGORIES,
  SETTING_AUTO_CONFIG,
  SETTING_ACTIVITY_MAP,
  DEFAULT_AUTOMATION_CONFIG,
  getWorldDataRevision,
  markWorldDataDirty,
  localizeCategoryLabel,
  getArchivePackName,
  getArchivePackCollectionId,
  formatByteSize,
  estimateDocumentBytes,
  getFolderPathNames,
  getAutomationConfig,
  saveAutomationConfig,
  getActivityMap,
  recordDocumentActivity,
  getDocumentLastActiveMs,
  isDocumentPinned,
  toggleDocumentPin,
  buildWorldReferenceGraph,
  isSceneProtected,
  getProtectionReason,
  collectProtectedActorSets,
  isActorProtected,
  analyzeWorldDocuments,
  recomputeReportStaleness,
  updateReportEntryPin,
  analyzeArchivePacks,
  findExclusiveSceneDependencies,
  archiveDocumentsToCompendium,
  restoreDocumentsFromArchive,
  pruneOldChatMessages,
  planAutoArchive,
  runAutoArchive,
  undoLastAutoArchive,
  parseWorldArchiveUuid,
  openOrUnpackArchivedUuid,
  refreshArchiveIndexCache,
  warmArchiveIndexCache,
  clearArchiveIndexCache,
  getArchiveIndexEntry,
  installAutoUnpackEngine,
  installActivityTracker,
  scheduleAutoArchiveCheck
};

// ---------------------------------------------------------------------------
// ApplicationV2 World Optimizer UI
// ---------------------------------------------------------------------------

const VLIST_ROW_HEIGHT = 44;
const VLIST_ROW_GAP = 4;
const VLIST_ROW_STRIDE = VLIST_ROW_HEIGHT + VLIST_ROW_GAP;
const VLIST_OVERSCAN = 6;

function createWorldOptimizerAppClass() {
  const BaseApp = globalThis.foundry?.applications?.api?.ApplicationV2;
  if (!BaseApp) return null;

  return class BoundlessWorldOptimizerApp extends BaseApp {
    static DEFAULT_OPTIONS = {
      id: "boundless-world-optimizer",
      classes: ["boundless-wopt-window"],
      tag: "div",
      window: {
        title: "BOUNDLESS.WorldOptimizer.Title",
        icon: "fa-solid fa-gauge-high",
        resizable: true
      },
      position: {
        width: 820,
        height: 620
      }
    };

    constructor(options = {}) {
      super(options);
      this._tab = "world"; // "world" | "archive" | "auto"
      this._category = "Item";
      this._categoryInitialized = false;
      this._archiveCategory = "Item";
      this._search = "";
      this._selected = new Map();
      this._archiveSelected = new Map();
      this._chatKeep = 30;
      this._busy = false;
      this._progressText = "";
      this._progressPct = 0;
      this._worldReport = null;
      this._archiveReport = null;
      this._autoConfig = null;
      this._autoPlan = null;
      this._reportRevision = -1;
      this._archiveRevision = -1;
      this._resetListScroll = false;
      this._pinningKeys = new Set();

      this._boundContent = null;
      this._eventAbort = null;
      this._vlistState = null;
      this._vlistRaf = 0;
      this._vlistRo = null;
      this._searchRaf = 0;
      this._progressRaf = 0;
    }

    async _ensureData(force = false) {
      const rev = getWorldDataRevision();
      const needWorld = force || !this._worldReport || this._reportRevision !== rev;
      const needArchive = force || !this._archiveReport || this._archiveRevision !== rev;
      if (needWorld || !this._autoConfig) {
        this._autoConfig = getAutomationConfig();
      }
      if (needWorld) {
        this._worldReport = analyzeWorldDocuments(globalThis.game, globalThis.canvas, { config: this._autoConfig });
        this._autoPlan = planAutoArchive(this._worldReport, this._autoConfig);
        this._reportRevision = rev;
        if (!this._categoryInitialized) {
          const defaultCat = this._worldReport.categories
            .filter((c) => c.archivable && c.archivableBytes > 0)
            .sort((a, b) => b.archivableBytes - a.archivableBytes)[0];
          if (defaultCat) this._category = defaultCat.type;
          this._categoryInitialized = true;
        }
      }
      if (needArchive) {
        this._archiveReport = await analyzeArchivePacks();
        this._archiveRevision = rev;
        this._ensureNonEmptyArchiveCategory();
      }
    }

    _ensureNonEmptyArchiveCategory() {
      const cats = this._archiveReport?.categories ?? [];
      if (!cats.length) return;
      const cur = cats.find((c) => c.type === this._archiveCategory);
      if (cur && cur.count > 0) return;
      const nonEmpty = cats.find((c) => c.count > 0);
      if (nonEmpty) this._archiveCategory = nonEmpty.type;
    }

    _getSelectedSet(map, key) {
      let s = map.get(key);
      if (!s) {
        s = new Set();
        map.set(key, s);
      }
      return s;
    }

    _computeSelectedStats() {
      let count = 0;
      let bytes = 0;
      if (!this._worldReport) return { count, bytes };
      for (const cat of this._worldReport.categories) {
        const sel = this._selected.get(cat.type);
        if (!sel?.size) continue;
        for (const e of cat.entries) {
          if (sel.has(e.id) && !e.protected) {
            count++;
            bytes += e.bytes;
          }
        }
      }
      return { count, bytes };
    }

    _computeArchiveSelectedCount() {
      let count = 0;
      for (const s of this._archiveSelected.values()) count += s.size;
      return count;
    }

    _formatIdleLabel(idleDays) {
      if (idleDays === null || idleDays === undefined) return "";
      if (idleDays === 0) return loc("BOUNDLESS.WorldOptimizer.IdleToday", "Today");
      return locFmt("BOUNDLESS.WorldOptimizer.IdleDays", { days: idleDays }, `${idleDays}d`);
    }

    _getCurrentWorldCategory() {
      const cats = this._worldReport?.categories ?? [];
      return cats.find((c) => c.type === this._category) ?? cats[0] ?? null;
    }

    _getCurrentArchiveCategory() {
      const cats = this._archiveReport?.categories ?? [];
      return cats.find((c) => c.type === this._archiveCategory) ?? cats[0] ?? null;
    }

    _getFilteredEntries(mode) {
      const q = this._search.trim().toLowerCase();
      if (mode === "world") {
        const cat = this._getCurrentWorldCategory();
        if (!cat || !cat.archivable) return { cat, entries: [] };
        if (!q) return { cat, entries: cat.entries };
        return {
          cat,
          entries: cat.entries.filter((e) => {
            if (e.searchText !== undefined) return e.searchText.includes(q);
            return e.name.toLowerCase().includes(q) || e.folderPath.some((f) => f.toLowerCase().includes(q));
          })
        };
      }
      const cat = this._getCurrentArchiveCategory();
      if (!cat) return { cat: null, entries: [] };
      if (!q) return { cat, entries: cat.entries };
      return {
        cat,
        entries: cat.entries.filter((e) => (e.searchText ?? e.name.toLowerCase()).includes(q))
      };
    }

    _renderWorldRowHtml(cat, e, selSet, strings) {
      const checked = !e.protected && selSet.has(e.id);
      const folderText = e.folderText ?? (e.folderPath?.length ? e.folderPath.join(" / ") : "");
      const idleLabel = this._formatIdleLabel(e.idleDays);
      const metaParts = folderText && idleLabel ? `${folderText} · ${idleLabel}` : (folderText || idleLabel);
      const reasonLabel = e.reasonLabelKey
        ? loc(e.reasonLabelKey, strings.badgeProtected)
        : strings.badgeProtected;

      const badges = `${
        e.protected ? `<span class="boundless-wopt__badge boundless-wopt__badge--protected">${escapeHtml(reasonLabel)}</span>` : ""
      }${
        (!e.protected && e.isStale) ? `<span class="boundless-wopt__badge boundless-wopt__badge--stale">${strings.badgeStaleEsc}</span>` : ""
      }${
        e.isDuplicate ? `<span class="boundless-wopt__badge boundless-wopt__badge--dup">${strings.badgeDupEsc}</span>` : ""
      }`;

      const pinTooltip = e.pinned ? strings.unpinTipEsc : strings.pinTipEsc;
      const thumbHtml = e.img
        ? `<img class="boundless-wopt__thumb" src="${escapeHtml(e.img)}" alt="" loading="lazy" decoding="async">`
        : `<span class="boundless-wopt__thumb boundless-wopt__thumb--icon"><i class="fa-solid ${strings.catIconEsc}" inert></i></span>`;

      return `<div class="boundless-wopt__row ${checked ? "selected" : ""} ${e.protected ? "is-protected" : ""}" data-row-id="${escapeHtml(e.id)}"><label class="boundless-wopt__row-click"><input type="checkbox" class="boundless-wopt__check" data-action="toggleDoc" data-type="${strings.catTypeEsc}" data-id="${escapeHtml(e.id)}" ${checked ? "checked" : ""} ${(e.protected || this._busy) ? "disabled" : ""}>${thumbHtml}<span class="boundless-wopt__row-main"><span class="boundless-wopt__row-name">${escapeHtml(e.name)}</span>${metaParts ? `<span class="boundless-wopt__row-folder">${escapeHtml(metaParts)}</span>` : ""}</span></label>${badges}<span class="boundless-wopt__row-size">${escapeHtml(formatByteSize(e.bytes))}</span><button type="button" class="boundless-wopt__icon-btn ${e.pinned ? "is-pinned" : ""}" data-action="togglePin" data-type="${strings.catTypeEsc}" data-id="${escapeHtml(e.id)}" data-tooltip="${pinTooltip}" aria-label="${pinTooltip}" ${this._busy ? "disabled" : ""}><i class="fa-solid fa-thumbtack" inert></i></button></div>`;
    }

    _renderArchiveRowHtml(cat, e, selSet, strings) {
      const checked = selSet.has(e.id);
      const thumbHtml = e.img
        ? `<img class="boundless-wopt__thumb" src="${escapeHtml(e.img)}" alt="" loading="lazy" decoding="async">`
        : `<span class="boundless-wopt__thumb boundless-wopt__thumb--icon"><i class="fa-solid ${strings.catIconEsc}" inert></i></span>`;

      return `<div class="boundless-wopt__row ${checked ? "selected" : ""}" data-row-id="${escapeHtml(e.id)}"><label class="boundless-wopt__row-click"><input type="checkbox" class="boundless-wopt__check" data-action="toggleArchiveDoc" data-type="${strings.catTypeEsc}" data-id="${escapeHtml(e.id)}" ${checked ? "checked" : ""} ${this._busy ? "disabled" : ""}>${thumbHtml}<span class="boundless-wopt__row-main"><span class="boundless-wopt__row-name">${escapeHtml(e.name)}</span></span></label><button type="button" class="boundless-wopt__icon-btn" data-action="unpackAndOpen" data-type="${strings.catTypeEsc}" data-id="${escapeHtml(e.id)}" data-tooltip="${strings.openTipEsc}" aria-label="${strings.openTipEsc}" ${this._busy ? "disabled" : ""}><i class="fa-solid fa-arrow-up-right-from-square" inert></i></button></div>`;
    }

    async _renderHTML() {
      await this._ensureData(false);
      const w = this._worldReport;
      const a = this._archiveReport;
      const cfg = this._autoConfig;
      const plan = this._autoPlan || { totalCount: 0, totalBytes: 0 };
      const selStats = this._computeSelectedStats();
      const archSelCount = this._computeArchiveSelectedCount();

      const wrapper = document.createElement("div");
      wrapper.className = "boundless-wopt";

      const isWorld = this._tab === "world";
      const isArchive = this._tab === "archive";
      const curWorldCat = this._getCurrentWorldCategory();
      const curArchCat = this._getCurrentArchiveCategory();

      // Summary strip (3 flat tiles)
      const summaryHtml = `
        <div class="boundless-wopt__summary">
          <div class="boundless-wopt__stat">
            <span class="boundless-wopt__stat-label">${escapeHtml(loc("BOUNDLESS.WorldOptimizer.WorldWeight", "World data"))}</span>
            <span class="boundless-wopt__stat-value" data-stat="worldBytes">${escapeHtml(formatByteSize(w.totalBytes))}</span>
          </div>
          <div class="boundless-wopt__stat">
            <span class="boundless-wopt__stat-label">${escapeHtml(loc("BOUNDLESS.WorldOptimizer.SafeToArchive", "Safe to archive"))}</span>
            <span class="boundless-wopt__stat-value boundless-wopt__stat-value--accent" data-stat="archivableBytes">${escapeHtml(formatByteSize(w.archivableBytes))}</span>
          </div>
          <div class="boundless-wopt__stat">
            <span class="boundless-wopt__stat-label">${escapeHtml(loc("BOUNDLESS.WorldOptimizer.ArchivedTotal", "In archive"))}</span>
            <span class="boundless-wopt__stat-value" data-stat="archivedTotal">${a.totalArchived}</span>
          </div>
        </div>
      `;

      // Tabs (strictly no counters)
      const tabsHtml = `
        <nav class="boundless-wopt__tabs">
          <button type="button" class="boundless-wopt__tab ${isWorld ? "active" : ""}" data-action="switchTab" data-tab="world" ${this._busy ? "disabled" : ""}>
            <i class="fa-solid fa-magnifying-glass-chart" inert></i>
            <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.TabAnalyze", "World analysis"))}</span>
          </button>
          <button type="button" class="boundless-wopt__tab ${isArchive ? "active" : ""}" data-action="switchTab" data-tab="archive" ${this._busy ? "disabled" : ""}>
            <i class="fa-solid fa-box-archive" inert></i>
            <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.TabArchive", "Archive"))}</span>
          </button>
          <button type="button" class="boundless-wopt__tab ${(!isWorld && !isArchive) ? "active" : ""}" data-action="switchTab" data-tab="auto" ${this._busy ? "disabled" : ""}>
            <i class="fa-solid fa-wand-magic-sparkles" inert></i>
            <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.TabAuto", "Automation"))}</span>
          </button>
        </nav>
      `;

      let bodyHtml = "";
      if (isWorld) {
        const navHtml = w.categories.map((cat) => {
          const active = cat.type === curWorldCat?.type;
          const hasSel = (this._selected.get(cat.type)?.size ?? 0) > 0;
          return `
            <button type="button" class="boundless-wopt__nav-item ${active ? "selected" : ""} ${hasSel ? "has-selection" : ""}" data-action="selectCategory" data-type="${escapeHtml(cat.type)}" ${this._busy ? "disabled" : ""}>
              <div class="boundless-wopt__nav-top">
                <i class="fa-solid ${escapeHtml(cat.icon)} boundless-wopt__nav-icon" inert></i>
                <span class="boundless-wopt__nav-name">${escapeHtml(cat.label)}</span>
                <span class="boundless-wopt__nav-size">${escapeHtml(formatByteSize(cat.totalBytes))}</span>
              </div>
              <div class="boundless-wopt__nav-bar">
                <div class="boundless-wopt__nav-fill" style="width:${cat.sharePct}%"></div>
              </div>
            </button>
          `;
        }).join("");

        let detailHtml = "";
        if (curWorldCat?.type === "ChatMessage") {
          const msgCount = curWorldCat.count;
          const canPrune = msgCount > this._chatKeep;
          detailHtml = `
            <div class="boundless-wopt__chat-box">
              <div class="boundless-wopt__section-title">${escapeHtml(curWorldCat.label)}</div>
              <div class="boundless-wopt__chat-row">
                <span class="boundless-wopt__chat-metric">${escapeHtml(loc("BOUNDLESS.WorldOptimizer.ChatCount", "Messages"))}</span>
                <strong class="boundless-wopt__chat-val">${msgCount}</strong>
              </div>
              <div class="boundless-wopt__chat-row">
                <span class="boundless-wopt__chat-metric">${escapeHtml(loc("BOUNDLESS.WorldOptimizer.ChatKeepLabel", "Keep latest"))}</span>
                <input type="number" class="boundless-wopt__num-input" data-field="chatKeep" min="0" max="500" value="${this._chatKeep}" ${this._busy ? "disabled" : ""}>
              </div>
              <div class="boundless-wopt__chat-actions">
                <button type="button" class="boundless-wopt__btn boundless-wopt__btn--danger" data-action="pruneChat" ${(!canPrune || this._busy) ? "disabled" : ""}>
                  <i class="fa-solid fa-broom" inert></i>
                  <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.PruneChatBtn", "Clean old messages"))}</span>
                </button>
              </div>
            </div>
          `;
        } else if (curWorldCat) {
          const toolbarHtml = `
            <div class="boundless-wopt__toolbar">
              <div class="boundless-wopt__search-wrap">
                <i class="fa-solid fa-magnifying-glass boundless-wopt__search-icon" inert></i>
                <input type="search" class="boundless-wopt__search" data-field="search" value="${escapeHtml(this._search)}" placeholder="${escapeHtml(loc("BOUNDLESS.WorldOptimizer.SearchPlaceholder", "Search"))}" ${this._busy ? "disabled" : ""}>
              </div>
              <button type="button" class="boundless-wopt__btn" data-action="selectStale" data-tooltip="${escapeHtml(locFmt("BOUNDLESS.WorldOptimizer.SelectStaleTip", { days: cfg.autoPackDays }))}" ${this._busy ? "disabled" : ""}>
                <i class="fa-solid fa-clock-rotate-left" inert></i>
                <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.SelectStale", "Select stale"))}</span>
              </button>
              <button type="button" class="boundless-wopt__btn" data-action="selectSafe" ${this._busy ? "disabled" : ""}>
                <i class="fa-solid fa-check-double" inert></i>
                <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.SelectSafe", "Select safe"))}</span>
              </button>
              <button type="button" class="boundless-wopt__btn" data-action="clearSelection" ${this._busy ? "disabled" : ""}>
                <i class="fa-solid fa-xmark" inert></i>
                <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.ClearSelection", "Clear"))}</span>
              </button>
            </div>
          `;

          detailHtml = `${toolbarHtml}<div class="boundless-wopt__list" data-scroll-id="world-list" data-vlist="world"></div>`;
        }

        bodyHtml = `
          <div class="boundless-wopt__split">
            <aside class="boundless-wopt__nav">${navHtml}</aside>
            <section class="boundless-wopt__detail">${detailHtml}</section>
          </div>
        `;
      } else if (isArchive) {
        const navHtml = a.categories.map((cat) => {
          const active = cat.type === curArchCat?.type;
          const isEmpty = cat.count === 0;
          const hasSel = (this._archiveSelected.get(cat.type)?.size ?? 0) > 0;
          return `
            <button type="button" class="boundless-wopt__nav-item ${active ? "selected" : ""} ${isEmpty ? "is-empty" : ""} ${hasSel ? "has-selection" : ""}" data-action="selectArchiveCategory" data-type="${escapeHtml(cat.type)}" ${this._busy ? "disabled" : ""}>
              <div class="boundless-wopt__nav-top">
                <i class="fa-solid ${escapeHtml(cat.icon)} boundless-wopt__nav-icon" inert></i>
                <span class="boundless-wopt__nav-name">${escapeHtml(cat.label)}</span>
              </div>
            </button>
          `;
        }).join("");

        const toolbarHtml = `
          <div class="boundless-wopt__toolbar">
            <div class="boundless-wopt__search-wrap">
              <i class="fa-solid fa-magnifying-glass boundless-wopt__search-icon" inert></i>
              <input type="search" class="boundless-wopt__search" data-field="search" value="${escapeHtml(this._search)}" placeholder="${escapeHtml(loc("BOUNDLESS.WorldOptimizer.SearchPlaceholder", "Search"))}" ${this._busy ? "disabled" : ""}>
            </div>
            <button type="button" class="boundless-wopt__btn" data-action="selectAllArchive" ${this._busy ? "disabled" : ""}>
              <i class="fa-solid fa-check-double" inert></i>
              <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.SelectAll", "Select all"))}</span>
            </button>
            <button type="button" class="boundless-wopt__btn" data-action="clearArchiveSelection" ${this._busy ? "disabled" : ""}>
              <i class="fa-solid fa-xmark" inert></i>
              <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.ClearSelection", "Clear"))}</span>
            </button>
          </div>
        `;

        bodyHtml = `
          <div class="boundless-wopt__split">
            <aside class="boundless-wopt__nav">${navHtml}</aside>
            <section class="boundless-wopt__detail">${toolbarHtml}<div class="boundless-wopt__list" data-scroll-id="archive-list" data-vlist="archive"></div></section>
          </div>
        `;
      } else {
        const typeChecksHtml = WORLD_OPTIMIZER_CATEGORIES
          .filter((c) => c.archivable)
          .map((c) => {
            const on = Boolean(cfg.autoPackTypes?.[c.type]);
            return `
              <label class="boundless-wopt__chip ${on ? "is-active" : ""}">
                <input type="checkbox" data-auto-type="${escapeHtml(c.type)}" ${on ? "checked" : ""} ${this._busy ? "disabled" : ""}>
                <i class="fa-solid ${escapeHtml(c.icon)}" inert></i>
                <span>${escapeHtml(localizeCategoryLabel(c))}</span>
              </label>
            `;
          }).join("");

        const lastBatch = cfg.lastAutoPackBatch;
        const lastBatchHtml = lastBatch?.count > 0
          ? `
            <div class="boundless-wopt__auto-card boundless-wopt__auto-card--undo">
              <div class="boundless-wopt__auto-row">
                <div class="boundless-wopt__auto-text">
                  <strong>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.LastAutoBatchTitle", "Last auto-archive run"))}</strong>
                  <span>${escapeHtml(locFmt("BOUNDLESS.WorldOptimizer.LastAutoBatchSummary", { count: lastBatch.count, size: formatByteSize(lastBatch.freedBytes || 0) }))}</span>
                </div>
                <button type="button" class="boundless-wopt__btn" data-action="undoAutoPack" ${this._busy ? "disabled" : ""}>
                  <i class="fa-solid fa-rotate-left" inert></i>
                  <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.UndoAutoPackBtn", "Undo last run"))}</span>
                </button>
              </div>
            </div>
          `
          : "";

        bodyHtml = `
          <div class="boundless-wopt__auto-wrap" data-scroll-id="auto-pane">
            <div class="boundless-wopt__auto-card">
              <div class="boundless-wopt__section-title">${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoPackSection", "Auto-archive"))}</div>

              <div class="boundless-wopt__auto-row">
                <div class="boundless-wopt__auto-text">
                  <strong>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoModeLabel", "Mode"))}</strong>
                  <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoModeHint", "Runs silently for the active GM at most once every 12 hours."))}</span>
                </div>
                <select class="boundless-wopt__select" data-auto-field="autoPackMode" ${this._busy ? "disabled" : ""}>
                  <option value="off" ${cfg.autoPackMode === "off" ? "selected" : ""}>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoModeOff", "Off"))}</option>
                  <option value="notify" ${cfg.autoPackMode === "notify" ? "selected" : ""}>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoModeNotify", "Notify only"))}</option>
                  <option value="auto" ${cfg.autoPackMode === "auto" ? "selected" : ""}>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoModeAuto", "Automatic"))}</option>
                </select>
              </div>

              <div class="boundless-wopt__auto-row">
                <div class="boundless-wopt__auto-text">
                  <strong>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoDaysLabel", "Inactivity threshold in days"))}</strong>
                  <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoDaysHint", "Only unprotected documents unused longer than this period are archived."))}</span>
                </div>
                <input type="number" class="boundless-wopt__num-input" data-auto-field="autoPackDays" min="1" max="365" value="${cfg.autoPackDays}" ${this._busy ? "disabled" : ""}>
              </div>

              <div class="boundless-wopt__auto-block">
                <span class="boundless-wopt__auto-label">${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoTypesLabel", "Document types"))}</span>
                <div class="boundless-wopt__chips">${typeChecksHtml}</div>
              </div>

              <div class="boundless-wopt__auto-row">
                <div class="boundless-wopt__auto-text">
                  <strong>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoChatKeepLabel", "Auto-prune chat keep latest"))}</strong>
                  <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoChatKeepHint", "Set 0 to leave chat messages untouched."))}</span>
                </div>
                <input type="number" class="boundless-wopt__num-input" data-auto-field="autoPackChatKeep" min="0" max="500" value="${cfg.autoPackChatKeep}" ${this._busy ? "disabled" : ""}>
              </div>
            </div>

            <div class="boundless-wopt__auto-card">
              <div class="boundless-wopt__section-title">${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoUnpackSection", "Auto-unpack and dependencies"))}</div>

              <label class="boundless-wopt__toggle-row">
                <span class="boundless-wopt__auto-text">
                  <strong>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoUnpackLabel", "Seamless UUID link unpack"))}</strong>
                  <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoUnpackHint", "Keeps links to archived documents alive and unpacks them automatically when clicked by the GM."))}</span>
                </span>
                <input type="checkbox" data-auto-field="autoUnpackEnabled" ${cfg.autoUnpackEnabled ? "checked" : ""} ${this._busy ? "disabled" : ""}>
              </label>

              <label class="boundless-wopt__toggle-row">
                <span class="boundless-wopt__auto-text">
                  <strong>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.CascadeDepsLabel", "Bundle scene actors and journals"))}</strong>
                  <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.CascadeDepsHint", "Archives exclusive scene NPCs and map notes together with the scene and restores them automatically when unpacking the scene."))}</span>
                </span>
                <input type="checkbox" data-auto-field="cascadeSceneDeps" ${cfg.cascadeSceneDeps ? "checked" : ""} ${this._busy ? "disabled" : ""}>
              </label>
            </div>

            <div class="boundless-wopt__auto-card">
              <div class="boundless-wopt__auto-row">
                <div class="boundless-wopt__auto-text">
                  <strong>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.AutoPreviewTitle", "Ready under current rules"))}</strong>
                  <span data-auto-preview>${escapeHtml(locFmt("BOUNDLESS.WorldOptimizer.AutoPreviewSummary", { count: plan.totalCount, size: formatByteSize(plan.totalBytes) }))}</span>
                </div>
              </div>
            </div>

            ${lastBatchHtml}
          </div>
        `;
      }

      const progressHtml = `
        <div class="boundless-wopt__progress" data-wopt-progress ${this._busy ? "" : "hidden"}>
          <div class="boundless-wopt__progress-track"><div class="boundless-wopt__progress-fill" style="width:${this._progressPct}%"></div></div>
          <span class="boundless-wopt__progress-text">${escapeHtml(this._progressText)}</span>
        </div>
      `;

      // Confirm button strictly on the LEFT, secondary/close on the RIGHT
      let footerLeftHtml = "";
      let footerMetaHtml = "";
      if (isWorld) {
        footerLeftHtml = `
          <button type="button" class="boundless-wopt__btn boundless-wopt__btn--primary" data-action="runArchive" ${(selStats.count === 0 || this._busy) ? "disabled" : ""}>
            <i class="fa-solid fa-box-archive" inert></i>
            <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.ArchiveSelected", "Move to archive"))}</span>
          </button>
        `;
        footerMetaHtml = selStats.count > 0 ? escapeHtml(formatByteSize(selStats.bytes)) : "";
      } else if (isArchive) {
        footerLeftHtml = `
          <button type="button" class="boundless-wopt__btn boundless-wopt__btn--primary" data-action="runRestore" ${(archSelCount === 0 || this._busy) ? "disabled" : ""}>
            <i class="fa-solid fa-arrow-rotate-left" inert></i>
            <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.RestoreSelected", "Restore to world"))}</span>
          </button>
        `;
      } else {
        footerLeftHtml = `
          <button type="button" class="boundless-wopt__btn boundless-wopt__btn--primary" data-action="runAutoPackNow" ${(plan.totalCount === 0 || this._busy) ? "disabled" : ""}>
            <i class="fa-solid fa-play" inert></i>
            <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.RunAutoPackNowBtn", "Run auto-archive now"))}</span>
          </button>
        `;
        footerMetaHtml = plan.totalCount > 0 ? escapeHtml(formatByteSize(plan.totalBytes)) : "";
      }

      const footerHtml = `
        <footer class="boundless-wopt__footer">
          ${footerLeftHtml}
          <span class="boundless-wopt__footer-meta" data-wopt-footer-meta>${footerMetaHtml}</span>
          <div class="boundless-wopt__footer-right">
            <button type="button" class="boundless-wopt__btn" data-action="rescan" ${this._busy ? "disabled" : ""}>
              <i class="fa-solid fa-rotate" inert></i>
              <span>${escapeHtml(loc("BOUNDLESS.WorldOptimizer.Rescan", "Rescan"))}</span>
            </button>
            <button type="button" class="boundless-wopt__btn" data-action="closeWindow" ${this._busy ? "disabled" : ""}>
              <span>${escapeHtml(loc("CLOSE", loc("BOUNDLESS.WorldOptimizer.Close", "Close")))}</span>
            </button>
          </div>
        </footer>
      `;

      wrapper.innerHTML = `${summaryHtml}${tabsHtml}${bodyHtml}${progressHtml}${footerHtml}`;
      return wrapper;
    }

    _teardownVirtualList() {
      if (this._vlistRaf) {
        cancelAnimationFrame(this._vlistRaf);
        this._vlistRaf = 0;
      }
      if (this._vlistRo) {
        this._vlistRo.disconnect();
        this._vlistRo = null;
      }
      this._vlistState = null;
    }

    _mountVirtualList(content, prevScroll = 0) {
      this._teardownVirtualList();
      const listEl = content.querySelector("[data-vlist]");
      if (!listEl) return;

      const mode = listEl.dataset.vlist;
      this._vlistState = {
        listEl,
        mode,
        spacer: null,
        viewport: null,
        cat: null,
        entries: [],
        start: -1,
        end: -1
      };

      this._refreshVirtualList({ resetScroll: this._resetListScroll, restoreScroll: prevScroll });
      this._resetListScroll = false;

      listEl.addEventListener("scroll", () => {
        if (this._vlistRaf) return;
        this._vlistRaf = requestAnimationFrame(() => {
          this._vlistRaf = 0;
          this._renderVirtualSlice(false);
        });
      }, { passive: true });

      if (typeof ResizeObserver === "function") {
        this._vlistRo = new ResizeObserver(() => {
          this._renderVirtualSlice(false);
        });
        this._vlistRo.observe(listEl);
      }
    }

    _refreshVirtualList({ resetScroll = false, restoreScroll = null } = {}) {
      const state = this._vlistState;
      if (!state?.listEl) return;
      const { cat, entries } = this._getFilteredEntries(state.mode);
      state.cat = cat;
      state.entries = entries;
      state.start = -1;
      state.end = -1;

      if (!entries.length) {
        state.spacer = null;
        state.viewport = null;
        const emptyIcon = state.mode === "archive" ? "fa-box-open" : "fa-inbox";
        const emptyText = state.mode === "archive"
          ? loc("BOUNDLESS.WorldOptimizer.EmptyArchive", "Archive is empty")
          : loc("BOUNDLESS.WorldOptimizer.EmptyCategory", "Nothing to show");
        state.listEl.innerHTML = `<div class="boundless-wopt__empty"><i class="fa-solid ${emptyIcon}" inert></i><p>${escapeHtml(emptyText)}</p></div>`;
        state.listEl.scrollTop = 0;
        return;
      }

      const totalHeight = Math.max(VLIST_ROW_HEIGHT, entries.length * VLIST_ROW_STRIDE - VLIST_ROW_GAP);
      if (!state.spacer || !state.viewport || !state.listEl.contains(state.spacer)) {
        const spacer = document.createElement("div");
        spacer.className = "boundless-wopt__vlist-spacer";
        const viewport = document.createElement("div");
        viewport.className = "boundless-wopt__vlist-viewport";
        spacer.appendChild(viewport);
        state.listEl.replaceChildren(spacer);
        state.spacer = spacer;
        state.viewport = viewport;
      }
      state.spacer.style.height = `${totalHeight}px`;

      if (resetScroll) {
        state.listEl.scrollTop = 0;
      } else if (typeof restoreScroll === "number" && restoreScroll > 0) {
        state.listEl.scrollTop = Math.min(restoreScroll, Math.max(0, totalHeight - (state.listEl.clientHeight || 0)));
      }

      this._renderVirtualSlice(true);
    }

    _renderVirtualSlice(force = false) {
      const state = this._vlistState;
      if (!state?.listEl || !state.viewport || !state.entries.length || !state.cat) return;

      const total = state.entries.length;
      const scrollTop = state.listEl.scrollTop;
      const viewH = state.listEl.clientHeight || 420;
      const start = Math.max(0, Math.floor(scrollTop / VLIST_ROW_STRIDE) - VLIST_OVERSCAN);
      const end = Math.min(total, Math.ceil((scrollTop + viewH) / VLIST_ROW_STRIDE) + VLIST_OVERSCAN);

      if (!force && start === state.start && end === state.end) return;
      state.start = start;
      state.end = end;

      const offsetY = start * VLIST_ROW_STRIDE;
      state.viewport.style.transform = `translate3d(0, ${offsetY}px, 0)`;

      const cat = state.cat;
      const parts = [];
      if (state.mode === "world") {
        const selSet = this._getSelectedSet(this._selected, cat.type);
        const badgeProtected = loc("BOUNDLESS.WorldOptimizer.BadgeProtected", "Protected");
        const strings = {
          catTypeEsc: escapeHtml(cat.type),
          catIconEsc: escapeHtml(cat.icon),
          badgeProtected,
          badgeStaleEsc: escapeHtml(loc("BOUNDLESS.WorldOptimizer.BadgeStale", "Stale")),
          badgeDupEsc: escapeHtml(loc("BOUNDLESS.WorldOptimizer.BadgeDuplicate", "Duplicate")),
          pinTipEsc: escapeHtml(loc("BOUNDLESS.WorldOptimizer.PinTooltip", "Pin in world")),
          unpinTipEsc: escapeHtml(loc("BOUNDLESS.WorldOptimizer.UnpinTooltip", "Unpin document"))
        };
        for (let i = start; i < end; i++) {
          parts.push(this._renderWorldRowHtml(cat, state.entries[i], selSet, strings));
        }
      } else {
        const selSet = this._getSelectedSet(this._archiveSelected, cat.type);
        const strings = {
          catTypeEsc: escapeHtml(cat.type),
          catIconEsc: escapeHtml(cat.icon),
          openTipEsc: escapeHtml(loc("BOUNDLESS.WorldOptimizer.UnpackAndOpenTooltip", "Restore and open"))
        };
        for (let i = start; i < end; i++) {
          parts.push(this._renderArchiveRowHtml(cat, state.entries[i], selSet, strings));
        }
      }

      state.viewport.innerHTML = parts.join("");
    }

    _syncSummary() {
      const root = this.element;
      if (!root || !this._worldReport || !this._archiveReport) return;
      const worldEl = root.querySelector('[data-stat="worldBytes"]');
      const archEl = root.querySelector('[data-stat="archivableBytes"]');
      const archivedEl = root.querySelector('[data-stat="archivedTotal"]');
      if (worldEl) worldEl.textContent = formatByteSize(this._worldReport.totalBytes);
      if (archEl) archEl.textContent = formatByteSize(this._worldReport.archivableBytes);
      if (archivedEl) archivedEl.textContent = String(this._archiveReport.totalArchived);
    }

    _syncSelectionIndicators() {
      const root = this.element;
      if (!root) return;
      const map = this._tab === "archive" ? this._archiveSelected : this._selected;
      for (const btn of root.querySelectorAll(".boundless-wopt__nav-item[data-type]")) {
        const hasSel = (map.get(btn.dataset.type)?.size ?? 0) > 0;
        btn.classList.toggle("has-selection", hasSel);
      }
    }

    _syncFooter() {
      const root = this.element;
      if (!root) return;
      const primaryBtn = root.querySelector(".boundless-wopt__btn--primary");
      const metaEl = root.querySelector("[data-wopt-footer-meta]");
      if (this._tab === "world") {
        const stats = this._computeSelectedStats();
        if (primaryBtn) primaryBtn.disabled = stats.count === 0 || this._busy;
        if (metaEl) metaEl.textContent = stats.count > 0 ? formatByteSize(stats.bytes) : "";
      } else if (this._tab === "archive") {
        const count = this._computeArchiveSelectedCount();
        if (primaryBtn) primaryBtn.disabled = count === 0 || this._busy;
        if (metaEl) metaEl.textContent = "";
      } else {
        const plan = this._autoPlan || { totalCount: 0, totalBytes: 0 };
        if (primaryBtn) primaryBtn.disabled = plan.totalCount === 0 || this._busy;
        if (metaEl) metaEl.textContent = plan.totalCount > 0 ? formatByteSize(plan.totalBytes) : "";
      }
      this._syncSelectionIndicators();
    }

    _cancelProgressRaf() {
      if (this._progressRaf) {
        cancelAnimationFrame(this._progressRaf);
        this._progressRaf = 0;
      }
    }

    _scheduleProgressSync() {
      if (this._progressRaf) return;
      this._progressRaf = requestAnimationFrame(() => {
        this._progressRaf = 0;
        const bar = this.element?.querySelector("[data-wopt-progress]");
        if (!bar) return;
        bar.hidden = !this._busy;
        const fill = bar.querySelector(".boundless-wopt__progress-fill");
        const text = bar.querySelector(".boundless-wopt__progress-text");
        if (fill) fill.style.width = `${this._progressPct}%`;
        if (text) text.textContent = this._progressText;
      });
    }

    _replaceHTML(result, content) {
      const prevScrollEl = content.querySelector("[data-scroll-id]");
      const prevScrollId = prevScrollEl?.dataset?.scrollId ?? null;
      const prevScroll = prevScrollEl?.scrollTop ?? 0;

      content.replaceChildren(result);

      const newScrollEl = content.querySelector("[data-scroll-id]");
      const sameScroll = !this._resetListScroll && prevScrollId && newScrollEl?.dataset?.scrollId === prevScrollId;

      if (content.querySelector("[data-vlist]")) {
        this._mountVirtualList(content, sameScroll ? prevScroll : 0);
      } else {
        this._teardownVirtualList();
        this._resetListScroll = false;
        if (newScrollEl && sameScroll && prevScroll > 0) {
          newScrollEl.scrollTop = prevScroll;
        }
      }

      this._ensureEventsBound(content);
    }

    _onClose(options) {
      this._teardownVirtualList();
      if (this._searchRaf) {
        cancelAnimationFrame(this._searchRaf);
        this._searchRaf = 0;
      }
      this._cancelProgressRaf();
      this._eventAbort?.abort();
      this._eventAbort = null;
      this._boundContent = null;
      this._pinningKeys.clear();
      return super._onClose?.(options);
    }

    _ensureEventsBound(root) {
      if (this._boundContent === root && this._eventAbort && !this._eventAbort.signal.aborted) {
        return;
      }
      this._eventAbort?.abort();
      this._eventAbort = new AbortController();
      this._boundContent = root;
      const { signal } = this._eventAbort;

      root.addEventListener("click", (ev) => {
        if (this._busy) return;
        const btn = ev.target?.closest?.("[data-action]");
        if (!btn || btn.tagName === "INPUT") return;
        const action = btn.dataset.action;
        if (action === "switchTab") {
          const nextTab = btn.dataset.tab || "world";
          if (nextTab === this._tab) return;
          this._tab = nextTab;
          if (nextTab === "archive") this._ensureNonEmptyArchiveCategory();
          this._search = "";
          this._resetListScroll = true;
          this.render();
        } else if (action === "selectCategory") {
          const nextCat = btn.dataset.type || "Item";
          if (nextCat === this._category) return;
          this._category = nextCat;
          this._search = "";
          this._resetListScroll = true;
          this.render();
        } else if (action === "selectArchiveCategory") {
          const nextCat = btn.dataset.type || "Item";
          if (nextCat === this._archiveCategory) return;
          this._archiveCategory = nextCat;
          this._search = "";
          this._resetListScroll = true;
          this.render();
        } else if (action === "selectStale") {
          const { cat, entries } = this._getFilteredEntries("world");
          if (cat) {
            const set = this._getSelectedSet(this._selected, cat.type);
            set.clear();
            for (const e of entries) {
              if (!e.protected && e.isStale) set.add(e.id);
            }
            this._renderVirtualSlice(true);
            this._syncFooter();
          }
        } else if (action === "selectSafe") {
          const { cat, entries } = this._getFilteredEntries("world");
          if (cat) {
            const set = this._getSelectedSet(this._selected, cat.type);
            for (const e of entries) {
              if (!e.protected) set.add(e.id);
            }
            this._renderVirtualSlice(true);
            this._syncFooter();
          }
        } else if (action === "clearSelection") {
          this._selected.get(this._category)?.clear();
          this._renderVirtualSlice(true);
          this._syncFooter();
        } else if (action === "selectAllArchive") {
          const { cat, entries } = this._getFilteredEntries("archive");
          if (cat) {
            const set = this._getSelectedSet(this._archiveSelected, cat.type);
            for (const e of entries) set.add(e.id);
            this._renderVirtualSlice(true);
            this._syncFooter();
          }
        } else if (action === "clearArchiveSelection") {
          this._archiveSelected.get(this._archiveCategory)?.clear();
          this._renderVirtualSlice(true);
          this._syncFooter();
        } else if (action === "togglePin") {
          this._handleTogglePin(btn.dataset.type, btn.dataset.id);
        } else if (action === "unpackAndOpen") {
          this._handleUnpackAndOpen(btn.dataset.type, btn.dataset.id);
        } else if (action === "rescan") {
          this._handleRescan();
        } else if (action === "runArchive") {
          this._handleArchive();
        } else if (action === "runRestore") {
          this._handleRestore();
        } else if (action === "runAutoPackNow") {
          this._handleRunAutoPackNow();
        } else if (action === "undoAutoPack") {
          this._handleUndoAutoPack();
        } else if (action === "pruneChat") {
          this._handlePruneChat();
        } else if (action === "closeWindow") {
          this.close();
        }
      }, { signal });

      root.addEventListener("change", (ev) => {
        if (this._busy) return;
        const target = ev.target;
        if (!target) return;
        if (target.dataset?.action === "toggleDoc") {
          const set = this._getSelectedSet(this._selected, target.dataset.type);
          if (target.checked) set.add(target.dataset.id);
          else set.delete(target.dataset.id);
          target.closest(".boundless-wopt__row")?.classList.toggle("selected", Boolean(target.checked));
          this._syncFooter();
        } else if (target.dataset?.action === "toggleArchiveDoc") {
          const set = this._getSelectedSet(this._archiveSelected, target.dataset.type);
          if (target.checked) set.add(target.dataset.id);
          else set.delete(target.dataset.id);
          target.closest(".boundless-wopt__row")?.classList.toggle("selected", Boolean(target.checked));
          this._syncFooter();
        } else if (target.dataset?.field === "chatKeep") {
          this._chatKeep = Math.max(0, Math.min(500, Math.round(Number(target.value) || 0)));
          target.value = String(this._chatKeep);
          this._syncChatPruneButton();
        } else if (target.dataset?.autoField) {
          this._handleAutoFieldChange(target.dataset.autoField, target);
        } else if (target.dataset?.autoType) {
          this._handleAutoTypeToggle(target.dataset.autoType, Boolean(target.checked), target);
        }
      }, { signal });

      root.addEventListener("input", (ev) => {
        if (this._busy) return;
        const target = ev.target;
        if (target?.dataset?.field === "search") {
          this._search = String(target.value || "");
          if (this._searchRaf) cancelAnimationFrame(this._searchRaf);
          this._searchRaf = requestAnimationFrame(() => {
            this._searchRaf = 0;
            this._refreshVirtualList({ resetScroll: true });
          });
        } else if (target?.dataset?.field === "chatKeep") {
          this._chatKeep = Math.max(0, Math.min(500, Math.round(Number(target.value) || 0)));
          this._syncChatPruneButton();
        }
      }, { signal });
    }

    _syncChatPruneButton() {
      const btn = this.element?.querySelector('[data-action="pruneChat"]');
      if (!btn) return;
      const chatCat = this._worldReport?.categories?.find((c) => c.type === "ChatMessage");
      const msgCount = chatCat?.count ?? 0;
      btn.disabled = this._busy || msgCount <= this._chatKeep;
    }

    _syncAutoPreview() {
      const previewEl = this.element?.querySelector("[data-auto-preview]");
      if (previewEl && this._autoPlan) {
        previewEl.textContent = locFmt("BOUNDLESS.WorldOptimizer.AutoPreviewSummary", {
          count: this._autoPlan.totalCount,
          size: formatByteSize(this._autoPlan.totalBytes)
        });
      }
      this._syncFooter();
    }

    async _handleAutoFieldChange(field, el) {
      const patch = {};
      if (field === "autoPackMode") {
        patch.autoPackMode = el.value;
      } else if (field === "autoPackDays") {
        const days = Math.max(1, Math.min(365, Math.round(Number(el.value) || 14)));
        el.value = String(days);
        patch.autoPackDays = days;
      } else if (field === "autoPackChatKeep") {
        const keep = Math.max(0, Math.min(500, Math.round(Number(el.value) || 0)));
        el.value = String(keep);
        patch.autoPackChatKeep = keep;
      } else if (field === "autoUnpackEnabled") {
        patch.autoUnpackEnabled = Boolean(el.checked);
      } else if (field === "cascadeSceneDeps") {
        patch.cascadeSceneDeps = Boolean(el.checked);
      }
      this._autoConfig = await saveAutomationConfig(patch);
      if (field === "autoPackDays" && this._worldReport) {
        recomputeReportStaleness(this._worldReport, this._autoConfig);
      }
      this._autoPlan = planAutoArchive(this._worldReport, this._autoConfig);
      this._syncAutoPreview();
    }

    async _handleAutoTypeToggle(docType, enabled, inputEl = null) {
      inputEl?.closest(".boundless-wopt__chip")?.classList.toggle("is-active", enabled);
      this._autoConfig = await saveAutomationConfig({ autoPackTypes: { [docType]: enabled } });
      this._autoPlan = planAutoArchive(this._worldReport, this._autoConfig);
      this._syncAutoPreview();
    }

    async _handleTogglePin(docType, docId) {
      if (this._busy || !docType || !docId) return;
      const pinKey = `${docType}.${docId}`;
      if (this._pinningKeys.has(pinKey)) return;
      this._pinningKeys.add(pinKey);
      try {
        await toggleDocumentPin(docType, docId);
        this._selected.get(docType)?.delete(docId);
        const updated = updateReportEntryPin(this._worldReport, docType, docId, {
          gameObj: globalThis.game,
          canvasObj: globalThis.canvas,
          config: this._autoConfig
        });
        if (updated) {
          this._reportRevision = getWorldDataRevision();
          this._autoPlan = planAutoArchive(this._worldReport, this._autoConfig);
          globalThis.game?.tooltip?.deactivate?.();
          this._syncSummary();
          this._renderVirtualSlice(true);
          this._syncFooter();
        } else {
          await this._ensureData(true);
          this.render();
        }
      } catch (err) {
        console.error(`${MODULE_ID} | Toggle pin failed:`, err);
      } finally {
        this._pinningKeys.delete(pinKey);
      }
    }

    async _handleUnpackAndOpen(docType, docId) {
      if (this._busy || !docType || !docId) return;
      this._busy = true;
      this._progressPct = 35;
      this._progressText = loc("BOUNDLESS.WorldOptimizer.ProgressRestoring", "Restoring");
      this.render();
      try {
        await openOrUnpackArchivedUuid(`${docType}.${docId}`, { forceUnpack: true });
      } catch (err) {
        console.error(`${MODULE_ID} | Unpack & open failed:`, err);
        globalThis.ui?.notifications?.error?.(
          locFmt("BOUNDLESS.WorldOptimizer.ActionFailed", { error: err?.message ?? String(err) })
        );
      } finally {
        this._cancelProgressRaf();
        this._busy = false;
        this._progressPct = 0;
        this._progressText = "";
        await this._ensureData(true);
        this.render();
      }
    }

    async _handleRescan() {
      if (this._busy) return;
      this._selected.clear();
      this._archiveSelected.clear();
      await this._ensureData(true);
      this.render();
    }

    async _confirmAction(title, content) {
      const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
      if (DialogV2?.confirm) {
        return Boolean(await DialogV2.confirm({
          window: { title },
          content: `<p>${escapeHtml(content)}</p>`,
          yes: { default: true },
          rejectClose: false
        }));
      }
      return true;
    }

    async _handleArchive() {
      if (this._busy) return;
      const stats = this._computeSelectedStats();
      if (!stats.count) return;

      const ok = await this._confirmAction(
        loc("BOUNDLESS.WorldOptimizer.ConfirmArchiveTitle", "Move to archive"),
        locFmt("BOUNDLESS.WorldOptimizer.ConfirmArchiveBody", {
          count: stats.count,
          size: formatByteSize(stats.bytes)
        })
      );
      if (!ok) return;

      this._busy = true;
      this._progressPct = 5;
      this._progressText = loc("BOUNDLESS.WorldOptimizer.ProgressArchiving", "Archiving");
      this.render();

      const cfg = this._autoConfig || getAutomationConfig();
      let totalMoved = 0;
      let totalFreed = 0;
      try {
        // Archive Scenes first so exclusive scene deps can cascade cleanly
        const order = ["Scene", "Actor", "Item", "JournalEntry", "RollTable"];
        const grandTotal = order.reduce((acc, t) => acc + (this._selected.get(t)?.size || 0), 0);
        let completedBefore = 0;
        for (const docType of order) {
          const set = this._selected.get(docType);
          if (!set?.size) continue;
          const ids = Array.from(set);
          const baseDone = completedBefore;
          const res = await archiveDocumentsToCompendium(docType, ids, {
            cascadeSceneDeps: docType === "Scene" && cfg.cascadeSceneDeps,
            onProgress: (done) => {
              const overall = Math.min(grandTotal, baseDone + done);
              this._progressPct = Math.max(5, Math.min(99, Math.round((overall / Math.max(1, grandTotal)) * 100)));
              this._progressText = locFmt("BOUNDLESS.WorldOptimizer.ProgressStep", { done: overall, total: grandTotal });
              this._scheduleProgressSync();
            }
          });
          completedBefore += ids.length;
          totalMoved += res.archivedIds.length + (res.cascaded?.Actor?.length || 0) + (res.cascaded?.JournalEntry?.length || 0);
          totalFreed += res.freedBytes;
        }
        this._selected.clear();
        globalThis.ui?.notifications?.info?.(
          locFmt("BOUNDLESS.WorldOptimizer.ArchiveDone", {
            count: totalMoved,
            size: formatByteSize(totalFreed)
          })
        );
      } catch (err) {
        console.error(`${MODULE_ID} | World Optimizer archive failed:`, err);
        globalThis.ui?.notifications?.error?.(
          locFmt("BOUNDLESS.WorldOptimizer.ActionFailed", { error: err?.message ?? String(err) })
        );
      } finally {
        this._cancelProgressRaf();
        this._busy = false;
        this._progressPct = 0;
        this._progressText = "";
        await this._ensureData(true);
        this.render();
      }
    }

    async _handleRestore() {
      if (this._busy) return;
      const count = this._computeArchiveSelectedCount();
      if (!count) return;

      this._busy = true;
      this._progressPct = 5;
      this._progressText = loc("BOUNDLESS.WorldOptimizer.ProgressRestoring", "Restoring");
      this.render();

      let totalRestored = 0;
      try {
        const order = ["Actor", "JournalEntry", "Item", "RollTable", "Scene"];
        const grandTotal = order.reduce((acc, t) => acc + (this._archiveSelected.get(t)?.size || 0), 0);
        let completedBefore = 0;
        for (const docType of order) {
          const set = this._archiveSelected.get(docType);
          if (!set?.size) continue;
          const ids = Array.from(set);
          const baseDone = completedBefore;
          const res = await restoreDocumentsFromArchive(docType, ids, {
            cascadeSceneDeps: docType === "Scene",
            onProgress: (done) => {
              const overall = Math.min(grandTotal, baseDone + done);
              this._progressPct = Math.max(5, Math.min(99, Math.round((overall / Math.max(1, grandTotal)) * 100)));
              this._progressText = locFmt("BOUNDLESS.WorldOptimizer.ProgressStep", { done: overall, total: grandTotal });
              this._scheduleProgressSync();
            }
          });
          completedBefore += ids.length;
          totalRestored += res.restoredIds.length + (res.cascadedRestored?.Actor?.length || 0) + (res.cascadedRestored?.JournalEntry?.length || 0);
        }
        this._archiveSelected.clear();
        globalThis.ui?.notifications?.info?.(
          locFmt("BOUNDLESS.WorldOptimizer.RestoreDone", { count: totalRestored })
        );
      } catch (err) {
        console.error(`${MODULE_ID} | World Optimizer restore failed:`, err);
        globalThis.ui?.notifications?.error?.(
          locFmt("BOUNDLESS.WorldOptimizer.ActionFailed", { error: err?.message ?? String(err) })
        );
      } finally {
        this._cancelProgressRaf();
        this._busy = false;
        this._progressPct = 0;
        this._progressText = "";
        await this._ensureData(true);
        this.render();
      }
    }

    async _handleRunAutoPackNow() {
      if (this._busy) return;
      const plan = this._autoPlan || { totalCount: 0, totalBytes: 0 };
      if (!plan.totalCount) return;

      const ok = await this._confirmAction(
        loc("BOUNDLESS.WorldOptimizer.RunAutoPackNowBtn", "Run auto-archive now"),
        locFmt("BOUNDLESS.WorldOptimizer.ConfirmArchiveBody", {
          count: plan.totalCount,
          size: formatByteSize(plan.totalBytes)
        })
      );
      if (!ok) return;

      this._busy = true;
      this._progressPct = 10;
      this._progressText = loc("BOUNDLESS.WorldOptimizer.ProgressArchiving", "Archiving");
      this.render();
      try {
        const res = await runAutoArchive({
          force: true,
          onProgress: (done, total) => {
            this._progressPct = Math.max(5, Math.min(99, Math.round((done / Math.max(1, total)) * 100)));
            this._progressText = locFmt("BOUNDLESS.WorldOptimizer.ProgressStep", { done, total });
            this._scheduleProgressSync();
          }
        });
        if (!res.skipped) {
          globalThis.ui?.notifications?.info?.(
            locFmt("BOUNDLESS.WorldOptimizer.AutoPackDone", {
              count: res.totalMoved,
              size: formatByteSize(res.totalFreed)
            })
          );
        }
      } catch (err) {
        console.error(`${MODULE_ID} | Run auto-archive failed:`, err);
        globalThis.ui?.notifications?.error?.(
          locFmt("BOUNDLESS.WorldOptimizer.ActionFailed", { error: err?.message ?? String(err) })
        );
      } finally {
        this._cancelProgressRaf();
        this._busy = false;
        this._progressPct = 0;
        this._progressText = "";
        await this._ensureData(true);
        this.render();
      }
    }

    async _handleUndoAutoPack() {
      if (this._busy) return;
      this._busy = true;
      this._progressPct = 15;
      this._progressText = loc("BOUNDLESS.WorldOptimizer.ProgressRestoring", "Restoring");
      this.render();
      try {
        const res = await undoLastAutoArchive({
          onProgress: (done, total) => {
            this._progressPct = Math.max(5, Math.min(99, Math.round((done / Math.max(1, total)) * 100)));
            this._progressText = locFmt("BOUNDLESS.WorldOptimizer.ProgressStep", { done, total });
            this._scheduleProgressSync();
          }
        });
        globalThis.ui?.notifications?.info?.(
          locFmt("BOUNDLESS.WorldOptimizer.RestoreDone", { count: res.restoredCount })
        );
      } catch (err) {
        console.error(`${MODULE_ID} | Undo auto-archive failed:`, err);
        globalThis.ui?.notifications?.error?.(
          locFmt("BOUNDLESS.WorldOptimizer.ActionFailed", { error: err?.message ?? String(err) })
        );
      } finally {
        this._cancelProgressRaf();
        this._busy = false;
        this._progressPct = 0;
        this._progressText = "";
        await this._ensureData(true);
        this.render();
      }
    }

    async _handlePruneChat() {
      if (this._busy) return;
      const total = globalThis.game?.messages?.size ?? 0;
      const toDelete = Math.max(0, total - this._chatKeep);
      if (!toDelete) return;

      const ok = await this._confirmAction(
        loc("BOUNDLESS.WorldOptimizer.PruneChatBtn", "Clean old messages"),
        locFmt("BOUNDLESS.WorldOptimizer.ConfirmPruneChatBody", {
          deleteCount: toDelete,
          keepCount: this._chatKeep
        })
      );
      if (!ok) return;

      this._busy = true;
      this.render();
      try {
        const res = await pruneOldChatMessages(this._chatKeep);
        globalThis.ui?.notifications?.info?.(
          locFmt("BOUNDLESS.WorldOptimizer.PruneChatDone", { count: res.deleted })
        );
      } catch (err) {
        console.error(`${MODULE_ID} | World Optimizer chat prune failed:`, err);
        globalThis.ui?.notifications?.error?.(
          locFmt("BOUNDLESS.WorldOptimizer.ActionFailed", { error: err?.message ?? String(err) })
        );
      } finally {
        this._busy = false;
        await this._ensureData(true);
        this.render();
      }
    }
  };
}

let _appInstance = null;

export function openWorldOptimizer() {
  if (!globalThis.game?.user?.isGM) return null;
  if (!_appInstance) {
    const Cls = createWorldOptimizerAppClass();
    if (!Cls) return null;
    _appInstance = new Cls();
  }
  _appInstance.render({ force: true });
  return _appInstance;
}

let _uiInstalled = false;

export function installWorldOptimizerUi() {
  if (_uiInstalled) return;
  _uiInstalled = true;

  Hooks.on("renderSettings", (_app, html) => {
    if (!globalThis.game?.user?.isGM) return;
    const el = html instanceof HTMLElement ? html : html?.[0];
    if (!el || el.querySelector("[data-boundless-world-optimizer]")) return;

    const docSection = el.querySelector("section.documentation")
      ?? el.querySelector("button[data-action='openDocumentation']")?.closest("section")
      ?? el.querySelector("button[data-action='openSupport']")?.closest("section");
    if (!docSection) return;

    // Native Foundry v14 Settings sidebar button markup (zero custom button overrides)
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.boundlessWorldOptimizer = "true";
    button.innerHTML = `<i class="fa-solid fa-gauge-high" inert></i> ${escapeHtml(loc("BOUNDLESS.WorldOptimizer.SettingsButton", "World Optimizer"))}`;
    button.addEventListener("click", () => openWorldOptimizer());
    docSection.append(button);
  });
}
