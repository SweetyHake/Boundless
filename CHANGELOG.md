# Changelog

## 1.5.4

- Optimize standard-scene rendering, panning, and multi-level switching: skip `PrimarySpriteMesh#updateTransform` on frustum-culled static tiles, split `updateStandardSceneCulling` into per-layer dirty masks, stop unnecessary `CanvasDepthMask.renderDirty` triggers on token/vision/lighting hooks, pre-upload sibling-level tile textures to GPU in `scheduleStandardLevelPrewarm`, and skip building bottom-level CPU opacity masks on single-level/lowest Boundless levels
- Extend `ApplicationV2` sheet render coalescing and minimized deferral to all Foundry VTT v14 game systems (`collectSystemSheetTargets`, excluding core base sheets and AppV1 sheets), preserve `createItem` priority during combat-turn coalescing, and eliminate O(M*N) `Collection#contents` scans in `ChatLogLimiterState` via cached key-index maps
- Fix Foundry v14 parity, cross-system safety, and edge cases: suppress duplicate `CanvasEdges#delete` tracking inside `CanvasEdges#set` (with throw rollback and live `edge.a`/`edge.b` AABB checks in `applyIncrementalEdgeIntersections`), avoid lazy `ActorDelta` materialization in `applyDedupedTokenStateFlags` while tracking `zIndex`/`mesh.alpha`, guard D&D 5e HP bar batching and `Scene#prepareBaseData`/`prepareDerivedData` in `runScopedSceneReset` for non-dnd5e systems, honor `perfLightingScale` on Boundless scenes, remove `will-change: transform` from dragged AppV2 windows, fix `wall-height` `losHeight` and cadence-throttled `pendingLive` rescheduling in `perf-vision-worker.mjs`, protect `MeasuredTemplate` textures during VRAM cleanup, add idle shutdown for `TileWorkerPool`, and fix Boundless marquee `targetObjects`, elevated `hoverFade`, `tileEdits` roof/Showstopper invalidation, and sibling-level remote door validation

## 1.5.3

- Remove scene baking, manifest edit baking, and scene unbaking subsystem (`scene-baker.mjs`, `config-ui.mjs`, `collectLevelSpatialData`, scene context-menu actions, progress styles, and localization strings)

## 1.5.2

- Eliminate combat and deferred stat-tracker freezes on unlinked and linked actors in `perf-cpu.mjs`: allow `ForcedReplacement` operators wrapping plain data (while still rejecting `ForcedDeletion`) for `flags.showstopper.statTracker`, allow `bloodied` and `system.favorites` in safe resource updates, and extend `isSafeNoItemImpactEffectData` for `concentrating`, `midi-qol.conditionRules`, DAE boilerplate (`stackable`, `showIcon`, `autoCreated`), movement / `dnd5e.advantage` / roll-mode / save-fail / `flags.midi-qol.(grants|advantage|disadvantage).*`, and flat `system.attributes.ac.bonus` changes
- Add safe local `Item` update fast-path (`system.uses.spent`, `system.quantity` with parent container chain invalidation, `flags.dnd5e.last.*`, `flags.showstopper.statTracker.*`, `flags.sgeh-2024-ru.lastAttackMode`) that re-initializes and prepares only the modified item(s) instead of rebuilding all actor items
- Add batched `computeBatch` sight and dynamic token-light sweeps with trajectory ring caching to the off-thread `Vision Worker` (`perf-vision-worker.mjs`, `vision-worker.mjs`)
- Honor D&D 5e `actorSizes[size].dynamicTokenScale`, `tokenSizeSync`, and `flags.dnd5e.lockScale` in macro-zoom `TokenImpostorLayer` rendering

## 1.5.1

- Remove World Optimizer subsystem (UI, world settings, styles, and localization strings) and remove F5 camera position persistence from `localStorage`
- Fix scene baking, manifest reload, and virtual layer editing reliability: wrap virtual wall and tile edits in `ForcedReplacement` to cleanly clear reset defaults and flags, revert wall placeables/quadtree/sheets and level flags on failed `scene.update`, detect newly added unbaked levels, suppress mid-commit auto-mounts, and flush texture/manifest caches on `manifestRev` updates
- Fix multi-level lighting, LOS, streaming, and token impostor parity: honor Foundry v14 tile anchor, rotation, scale, and hidden flags in `isLightIndoor`, emit canonical edges for moved virtual walls and doors, block cross-level wall leaks and invalid `senseInvisibility` burrowed visibility in `TokenImpostorLayer`, keep active-turn and targeted tokens visible at macro zoom in `TokenStreamer`, fix `MegaAudioStreamer` sound edits and sparse foreground `fgZ0` visibility, and pin `z=1` tiles across `applyVramProfile` switches
- Fix vanilla Foundry v14 CPU/GPU parity and module compatibility: protect `BaseRenderTexture` and `empyrea-api` rig/ring textures during stale VRAM cleanup while freeing stale `ImageBitmapResource` textures, compute edge intersections before cloning in `fastIdentifySweepEdges`, invalidate `staticSweepWrapper` on `PointDarknessSource` mutations, key `CanvasVisibility.testVisibility` cache on level and elevation, isolate `PIXI.EventBoundary` drag hitTest skips to `canvas.stage`, sort dirty children in `TokenUiBatcher`, isolate concurrent draws in `SharedVideoTokenPool`, and bypass `TextEditor.enrichHTML` caching for case-insensitive `&reference[...]` links

## 1.5.0

- Optimize CPU document, combat, and startup pipelines: fast resource-only `Actor#reset` skipping unchanged items (preserving `equipment` with `armor.magicalBonus`, conditional/resource-formula effects, and deep `dnd5e` activity formulas), drag-clone `ActorDelta` synthetic actor reuse with Copy-on-Write protection (eliminating 300-550 ms unlinked drag-start freezes), lazy pre-create `TokenDocument` delta guards with proper `initial -> derived -> final` effect ordering, boot micro-caches during `Game#initializeDocuments` (auto-tearing down before `setup` with `empyrea-api` and `dae` compatibility), and deferred `prepareDerivedData` for unattached world items
- Optimize `dnd5e` `BaseActorSheet` and chat log performance: first-render lazy hidden tabs, in-place spell slot `.pips` syncing, minimal DOM child reordering via `ItemListControls` `moveBefore`, `content-visibility: auto` on collapsed item rows, and hardened `LazyChat` chronology / anchor / concurrent flush handling with `Polyglot` safety
- Upgrade `TextureLoader` reliability and GPU pipelines: bypass PixiJS v7 `WorkerManager` LIFO deadlocks (`preferWorkers = false`), activity-aware 30s stall/retry timeouts with queued concurrency capping (`maxConcurrentRetries = 2`) and leak-free `PIXI.Assets.unload` / absolute-URL cache recovery, 4 ms per-frame deferred video upload budgeting, and empty background/coloration/weather render-pass bypasses
- Fix vanilla Foundry v14 parity and third-party module compatibility across `showstopper`, `multiple-rings`, `dae`, `vision-5e`, `gridventory`, `burn-living-map`, `midi-qol`, `polyglot`, and `empyrea-api`: isolate `fastCloneEdgeForSweep` `intersections`, disable Vision Worker / `_syncSweepCache` on levels with active `showstopper` vertical sight doors, guard `SharedVideoTokenPool` against `multiple-rings` video teardown, preserve non-enumerable `dae` `rollData` accessors with per-clone setter isolation and `libWrapper` `ignoreConflictsWith`, filter `imprecise`/`hearing` modes and `levelId` in token impostors, honor `Daylight` / `Sunbeam` priority over `Darkness` with Global Light in `ChunkedFogManager`, keep `CanvasDepthMask` active for animated video / `burn-living-map` / `door-peek` tiles, and respect `empyrea-api` `roofFogReveal` tiles and `@MidiTokenName` token visibility updates

## 1.4.4

- Add incremental `Edge` intersection updates (`applyIncrementalEdgeIntersections`) with coordinate-snapshot mutation detection and spatial geometry filtering that ignores non-surface regions, cutting door-toggle and darkness-sphere spikes on dense 2000+ wall scenes by up to 3x
- Add in-place DOM morphing for `dnd5e` `BaseActorSheet` tab re-renders (`spells`, `inventory`, `features`) preserving `<dnd5e-icon>` nodes, `<item-list-controls>` filters, expanded `.item-summary` blocks, and `<select multiple>` state while yielding to `Gridventory` on active grid tabs, plus token-owned dirty-tab hide guards and deferred-render fixes
- Add native 3D wall-height filtering (`empyrea-api`, `niks-wall-height`, `wall-height`), elevation-isolated caching, `vision-5e` `edgeTypes` guards, and `defineSurface` / active-darkness synchronous fallbacks to the off-thread `Vision Worker` and `_syncSweepCache`
- Fix vanilla Foundry v14 parity across CPU, fog, culling, chat, GPU, and World Optimizer: restore full `doc.reset()` in `runScopedSceneReset` (fixes revealed tokens staying at reduced alpha), intersect `ChunkedFogManager` `vs.light` with active point lights when global light is off, invalidate `cpu:cellFogCache` on `FogManager#save`/`reset`, fix 2-stage `Ctrl+A` under standard culling, align `VideoHelper#createThumbnail` cover scaling and `#thumbs` mirroring, fix cursor culler screen-space bounds, `darknessLevelMeshes` HiDPI scaling, `DoorMesh` depth-mask updates, `voidMesh` Z-isolation, chat chronology anchoring, `AudioStreamer` muffled effects, and archive re-updates / bare UUID region & macro references
- Fix teardown cleanup for shader prewarm `PIXI.Geometry` buffers, deferred token visibility queues, `TextureLoader` stall timers, and `ChunkedFogManager` clean-chunk unmount encoding

## 1.4.3

- Fix off-screen tokens staying invisible on zoom-out or scene return when Foundry v14 `Token#_refreshVisibility` clears `mesh.visible` while culled (`renderable = false`), safely preserving fog/hidden and Showstopper `_ssHideMesh` states
- Fix `BaseActorSheet` lazy hidden-tab optimization crashing `_renderAttunement` and leaving stale disabled inputs on `inventory` / `spells` tabs by preserving hidden tab DOM, skipping HP-independent tabs cleanly on HP-only updates, and restoring inputs on tab switch
- Fix bursty `PIXI.VideoResource#_onCanPlay` stagger resetting its per-frame budget after a slow (> 10 ms) cold video upload
- Optimize high-refresh (144 Hz) streaming and zooming on large multi-level / 200 PPI maps: fast-zoom LOD hold with velocity hysteresis, debounced viewport light sync with tighter animated-light promotion slices, cached `resolveVirtualTile` lookups, power-of-two virtual-tile prefetch bucketing, and skipped redundant `syncRoofTokenOcclusion` scans during pure camera pans
- Reduce CPU overhead during active movement and combat: time-sliced `rAF` chunking for stationary `vision-5e` tokens, extended scoped `Scene#reset()` coverage for `templates` and `preCreate`/`preDelete`, O(1) fast-skip for non-vision tokens in coalesced control vision, skipped redundant `refreshLighting` for non-light-emitting moving tokens, and `fastSig` caching in `applyLightingRenderScale`

## 1.4.2

- Collapse triple `Actor#prepareData` calls during unlinked token updates (`ActorDelta#updateSource` / `#updateSyntheticActor`) into a single final preparation pass, cutting AoE damage CPU time by ~4x
- Defer re-rendering of hidden inactive `BaseActorSheet` tabs (such as large `spells` and `inventory` tabs) on subsequent updates while clearing stale hidden DOM inputs for `FormDataExtended` safety, then render targeted `{ parts: [tab] }` on tab switch
- Coalesce `Token#_onControl` and `#_onRelease` vision-source loops into one microtask pass and skip re-computing unchanged active vision sources during multi-token selection
- Skip inactive-scene `TokenDocument#reset` cascades triggered during `Actor#prepareData` (e.g. status toggles across multi-scene worlds) and flush deferred tokens cleanly on `canvasInit`
- Stagger bursty `PIXI.VideoResource#_onCanPlay` uploads across animation frames (2 per frame, skipping protected scene backgrounds and background tabs) to eliminate scene-entry video upload stalls

## 1.4.1

- Add shared video-token decoder pool (`VideoHelper#cloneTexture`) that deduplicates identical `.webm` animated tokens (including Dynamic Token Ring subjects) into 1-3 phase-staggered decoders while keeping native `HTMLVideoElement` compatibility and safely guarding `BaseTexture#destroy`
- Optimize embedded document updates via scoped `Scene#reset()` (`patchSceneScopedReset`): single token, wall, tile, light, sound, note, and drawing updates now re-prepare only the modified document(s) instead of rebuilding all embedded documents on the scene, eliminating 25-200ms combat movement spikes
- Track direct runtime `CanvasEdges#set` / `#delete` mutations (e.g. Showstopper animated doors) so the vision worker and animated-movement throttle immediately switch to live synchronous edges while doors swing
- Preserve animated light shader uniforms (`ratio`, `brightnessPulse`, etc.) after `ls.refresh()` / `updateId` changes and explicit `animate(0)` resyncs during 60 Hz light throttling

## 1.4.0

- Add World Optimizer for archiving inactive world documents (`Scene`, `Actor`, `Item`, `JournalEntry`, `RollTable`) to compendium packs with reference-graph protection, pin overrides, automatic archiving, one-click undo, and transparent on-demand unpack on UUID open
- Add off-thread `ClockwiseSweep` Web Worker vision pipeline with smooth 60 Hz vision/fog pacing and frame interpolation during token movement, plus fast edge/vertex identification and `RenderFlags` pre-filtering on dense scenes
- Optimize 144 Hz rendering and dragging: skip `updateTransform` on culled placeables, fix token/note culling under `highlightObjects` and hidden `NotesLayer`, cap animated light shaders to 60 Hz with accumulated `dt`, bypass `InterfaceCanvasGroup` `VoidFilter` when zero visible `voidMesh` tokens are on screen, and skip `PIXI.EventBoundary.hitTest` during high-polling token drags
- Upgrade animated `.webm` video token management: deduplicate unchanged decoded frames via `totalVideoFrames` on high-refresh displays, pause tiny (< 36 px) distant video tokens, and enforce an adaptive concurrent active video token budget with priority for controlled/hovered tokens
- Fix scene loading hangs (38% stall on 100+ asset scenes) by capping unbounded `TextureLoader` batches to `maxConcurrent: 12` with automatic stall-retry recovery
- Add non-invasive `libWrapper` hook filtering for `walls-have-ears` when no `AmbientSound` sources or spatial token changes exist, and streamline settings by removing redundant FPS limiter and non-default toggles

## 1.3.5

- Fix pixelation on animated tokens under ambient darkness by keeping `effects.background.lighting` at full resolution on HiDPI displays while capping `CanvasDepthMask` to 1.0x
- Fix `vision-5e` imprecise-detection silhouette conflict by avoiding direct `token.isVisible` reads in state deduplication and visibility pruning, and support `basicSight` infinite range in broad-phase culling
- Optimize token drag, movement, and panning: add sub-frame `rAF` drag coalescing with `TokenRuler` cost tracking, grid-scaled heavy-scene vision/fog throttling during movement, quiet idle GPU pre-warming for culled static tile textures, and synchronized culling of `empyrea-parallax-*` auxiliary sprites
- Reduce multiplayer overhead: throttle off-screen token movement animations, cull off-screen remote cursors and `Drawing.shape` meshes, and coalesce burst `Players` / `CombatTracker` UI re-renders
- Prevent multi-GB scene-switch memory growth and core v14 DOM leaks: tune `TextureLoader.CACHE_TTL` (60-120s by VRAM profile), detach idle closed document sheets (`doc._sheet`) after 30s, and deduplicate repeated `foundry.utils.logCompatibilityWarning` stack captures (e.g. `midi-qol`)
- Fix `bakeSceneToPyramid` crash (`Wall does not exist`) caused by cascading tile-linked wall deletions by pruning walls, lights, and sounds before tiles with resilient retry handling

## 1.3.4

- Add configurable scene anti-aliasing setting (`perfAntiAliasing`: Auto, SMAA, FXAA) that uses single-pass `PIXI.FXAAFilter` on 2x+ HiDPI displays in Auto mode while keeping native `SMAA` on 1x displays
- Skip idle `SequencerInterfaceLayer` render passes whose empty `AlphaFilter` graphics triggered unnecessary fullscreen FBO binds and clears each frame
- Extend 1x HiDPI scaling to `effects.background.lighting`, `CanvasVisionMask`, and `CanvasOcclusionMask`, and switch standard-scene `CanvasDepthMask` to on-demand rendering
- Add pass-batched `WallsLayer` rendering with inline frustum culling, cull far off-screen `Token.mesh` primary meshes (including per-token filters), throttle micro-pan culling updates, and deduplicate unchanged stationary `TokenLayer#setAllRenderFlags({ refreshState: true })` broadcasts
- Add `Intl.NumberFormat`, `Localization#getListFormatter`, `Roll.parse` fast-path, and scoped `Actor#getRollData` micro-caches with automatic yielding when `empyrea-api` or `ag-perf-core` is active
- Improve `Dice So Nice` idle warmup timing and shadow/pipeline compilation, restore mipmap filtering on animated video tokens for smooth edges at all zoom levels, and remove the wall optimizer tool

## 1.3.3

- Fix `FXMaster 8.5.1` scene-switch freeze without F5 by sanitizing destroyed `GlobalEffectsCompositor` clip-mask references, guarding `GlobalEffectsStackLayer._animate` so `PIXI.Ticker` never stalls, and skipping idle FXMaster frame passes on scenes with no active effects
- Cap HiDPI (2x Retina) lighting, coloration, darkness, visibility filters and `illumination.renderTexture` to 1.0x in `auto` mode while preserving full 2x Retina sharpness for maps, tokens, and UI; disable redundant 3-pass `SMAAFilter` on 2x+ displays and `InterfaceCanvasGroup` `VoidFilter` on tokenless scenes
- Extend standard-scene frustum culling to pause off-screen `RenderedEffectSource#animate` ticks via `libWrapper` starting at 4+ lights/darkness sources
- Disable per-frame `mipmap` regeneration on animated WebM/MP4 token and tile video textures
- Add quiet idle pre-warming for `Dice So Nice` 3D dice geometries, face textures, and shader compilation (`compileAsync`) to eliminate first-roll combat hitches

## 1.3.2

- Add Compact Resident Mode for medium maps (<= 16k px): skip intermediate LODs, keep resident tiles and compact virtual props GPU-resident with zero-churn visibility toggling, and prewarm resident tiles silently in background
- Optimize token movement and perception pipeline: cache stationary `TokenDocument#getVisibilityTestPoints`, prune unchanged `refreshVisibility` flags before `refreshToken` hook storms, adaptively pace `Token#initializeSources` during movement animation, add cell visibility/fog caches and static light sweep deduplication
- Add lossless off-screen and hidden video texture culling for animated WebM/MP4 tokens and tiles
- Composite static ground-layer tiles directly into the baked WebP pyramid and filter already-deleted IDs during cascading Mass Edit deletions
- Remove Adaptive FPS throttling while keeping optional custom Max FPS ceiling (`perfMaxFps`), skip unnecessary `Impostor Atlas` creation on tactical scenes (< 80 tokens, < 20k px), and tighten moving-frame GPU upload budgets

## 1.3.1

- Short-circuit Health Estimate `refreshToken` overlay checks when tokens are not hovered, avoiding redundant visibility raycasts and combat list iterations during token movement

## 1.3.0

- Add performance suite with adaptive and custom max FPS limiter, lazy chat DOM history, D&D 5e and Tidy 5e sheet render coalescing, lightweight window drag and resize, low-spec UI mode, automatic WebP upload conversion, wall optimizer, and centralized wrapper/diagnostics
- Apply audit fixes across CPU, GPU, selection, lighting, chunked fog, scene dispatcher, and token streaming

## 1.2.1

- Migrate all core, GPU, selection, and token streaming patches to `libWrapper` and declare `lib-wrapper` as a required dependency
- Fix map flicker during zoom LOD transitions and indoor light bleeding through roofs at macro zoom
- Refactor core subsystems and hand off UX features (character pins, camera flight, fog brush, and POI) to Showstopper integration

## 1.2.0

- Add zero-config performance engine for all Foundry VTT v14 scenes: token UI layer batching, 2x sprite atlas for walls, control icons, doors, D&D 5e map location pins, and token status effects, precomputed Noise/FBM LUT for animated light shaders, CPU perception and drag optimization, standard-scene culling, and idle VRAM cleanup
- Match vanilla Foundry VTT v14 visuals 1-to-1 across wall lines, endpoints, control/door/pin/effect icons, 3-slice token resource bars, and native 1.0x lighting scale on High/Max modes
- Switch scene optimization and unbaking to an in-place single-scene workflow with lossless restoration of original background and foreground images
- Add IndexedDB light polygon cache (`poly-cache-db.mjs`), prebaked `bakedPolys`, idle adjacent-level prewarming, VRAM budget profiles, predictive tile prefetching, and manifest edit baking
- Add smart two-stage `Ctrl+A` selection, macro-zoom impostor box/click selection, and `O(K)` bulk selection batching
- Add full support for all 23 light animations and 4 darkness animations, smooth light-batch crossfading, and frame-budgeted tile/roof/door/token streaming
- Add built-in ABBA regression benchmark (`Boundless.perf.benchmark()`)
- Modularize core architecture and fix multi-level lighting, fog, visibility, WebGL context recovery, `ForcedDeletion` sync, and non-GM edge cases

## 1.1.3

- Add extended light parameter support (`speed`, `intensity`, `coloration`, `attenuation`, `luminosity`) for live lights, `MegaLightBatch`, light editor, and scene baker
- Add `dynamicLightMount` and `dynamicLightRetire` event bus hooks

## 1.1.2

- Add per-level `foreground` tile pyramid support (`foregroundPyramidBaseUrl`, sparse index, worker negative cache) and automatic foreground slicing in `scene-baker.mjs`
- Fix lower-level light bleed at max zoom-out (`z=0`) on multi-level scenes

## 1.1.1

- Optimize zoom and rendering for 144 FPS: eliminate `gl.readPixels` hover stalls, move LRU pruning to idle time, enable manual texture GC, cap worker roof decodes to 2048 px, and route static props through PIXI `batch`
- Add hidden lower-level opacity-mask culling and public `Boundless.on/off` event bus
- Fix `CanvasDepthMask` pooling (`pluginName = null`), door visibility at low zoom, and LOD thresholds

## 1.1.0

- Rename module to **Boundless** (`boundless`, `window.Boundless`) with automatic flag migration from `sh-megamap`
- Add Web Worker tile decoding pool (`createImageBitmap`, priority queue, `AbortController`, LRU VRAM eviction)
- Add client-side `Lazy TokenLayer` keeping 100% native `TokenDocument`s with viewport time-sliced `Token#draw()`, zoom LOD, and client-only LRU placeable eviction
- Add continental `superGrid` chunked streaming (`boundless-chunked-v1`), GPU `MegaLightBatch`, multi-level `Scene.levels` support, chunked Fog of War, macro atmosphere, POI fast-travel, ambient audio streaming, and native on-demand layer editors

## 1.0.0

- Initial giant-world (500×500) streaming prototype for Foundry VTT v14
