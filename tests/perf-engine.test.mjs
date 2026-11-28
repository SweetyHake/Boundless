import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveLightingScalePreset
} from "../scripts/perf-gpu.mjs";
import {
  buildMeasureCacheKey
} from "../scripts/perf-cpu.mjs";
import {
  computeExpandedViewport,
  rectsIntersect,
  collectSceneActiveAssetUrls
} from "../scripts/perf-auto.mjs";
import { wrapTargetMethod } from "../scripts/perf-patcher.mjs";
import { computeVisualDiff } from "../scripts/perf-benchmark.mjs";

test("resolveLightingScalePreset returns expected multipliers", () => {
  assert.deepEqual(resolveLightingScalePreset("full", 2), { illumination: 1, coloration: 1, darkness: 1 });
  assert.deepEqual(resolveLightingScalePreset("performance", 2), { illumination: 0.4, coloration: 0.65, darkness: 0.45 });
  assert.deepEqual(resolveLightingScalePreset("auto", 0), { illumination: 0.4, coloration: 0.65, darkness: 0.45 });
  assert.deepEqual(resolveLightingScalePreset("auto", 1), { illumination: 0.55, coloration: 0.85, darkness: 0.55 });
  assert.deepEqual(resolveLightingScalePreset("auto", 2), { illumination: 1, coloration: 1, darkness: 1 });
});

test("buildMeasureCacheKey distinguishes waypoints and rejects object options", () => {
  const wp1 = [{ x: 0, y: 0, elevation: 0 }, { x: 100, y: 200, elevation: 0 }];
  const wp2 = [{ x: 0, y: 0, elevation: 0 }, { x: 100, y: 200, elevation: 10 }];
  const k1 = buildMeasureCacheKey(wp1, { cost: 1 });
  const k2 = buildMeasureCacheKey(wp2, { cost: 1 });
  assert.ok(k1 && k2);
  assert.notEqual(k1, k2);
  assert.equal(buildMeasureCacheKey(wp1, { fn: { a: 1 } }), null);
});

test("computeExpandedViewport and rectsIntersect work with stage transform", () => {
  const stage = { worldTransform: { a: 0.5, d: 0.5, tx: -100, ty: -50 } };
  const screen = { x: 0, y: 0, width: 1000, height: 500 };
  // Unpadded world rect: x in [200..2200], y in [100..1100]
  const vp = computeExpandedViewport(stage, screen, 0.5, 400);
  assert.equal(vp.minX, 200 - 1000);
  assert.equal(vp.maxX, 2200 + 1000);
  assert.equal(vp.minY, 100 - 500);
  assert.equal(vp.maxY, 1100 + 500);

  assert.equal(rectsIntersect(0, 0, 50, 50, vp), true);
  assert.equal(rectsIntersect(5000, 5000, 5100, 5100, vp), false);
});

test("collectSceneActiveAssetUrls collects active scene and level assets", () => {
  const used = collectSceneActiveAssetUrls({
    background: { src: "worlds/test/map.webp?v=1" },
    levels: [{ background: { src: "worlds/test/floor2.webp" } }],
    tiles: [{ texture: { src: "assets/rug.webp" } }],
    tokens: [{ texture: { src: "tokens/hero.webp" }, ring: { subject: { texture: "tokens/hero_ring.webp" } } }]
  });
  assert.ok(used.has("worlds/test/map.webp"));
  assert.ok(used.has("worlds/test/floor2.webp"));
  assert.ok(used.has("assets/rug.webp"));
  assert.ok(used.has("tokens/hero.webp"));
  assert.ok(used.has("tokens/hero_ring.webp"));
});

test("wrapTargetMethod wraps once without double-wrapping", () => {
  const obj = { calls: 0, add(x) { this.calls++; return x + 1; } };
  wrapTargetMethod(obj, "add", "test.add", function (wrapped, x) {
    return wrapped(x) * 10;
  });
  wrapTargetMethod(obj, "add", "test.add", function (wrapped, x) {
    return wrapped(x) * 100;
  });
  assert.equal(obj.add(2), 30);
  assert.equal(obj.calls, 1);
});

test("collectSceneActiveAssetUrls supports v14 object foreground on scene and levels", () => {
  const used = collectSceneActiveAssetUrls({
    background: { src: "maps/base.webp" },
    foreground: { src: "maps/roof.webp", tint: "#ffffff" },
    levels: [
      { background: { src: "maps/lvl2_bg.webp" }, foreground: { src: "maps/lvl2_fg.webp" } }
    ]
  });
  assert.ok(used.has("maps/base.webp"));
  assert.ok(used.has("maps/roof.webp"));
  assert.ok(used.has("maps/lvl2_bg.webp"));
  assert.ok(used.has("maps/lvl2_fg.webp"));
});

test("computeVisualDiff measures identical and divergent RGBA frames accurately", () => {
  const a = new Uint8ClampedArray([100, 120, 140, 255, 50, 60, 70, 255, 200, 200, 200, 255, 10, 20, 30, 255]);
  const same = new Uint8ClampedArray(a);
  assert.deepEqual(computeVisualDiff(a, same, 20), { meanAbsDiff: 0, mismatchPct: 0, maxDelta: 0 });

  const b = new Uint8ClampedArray(a);
  b[0] = 160; // delta 60 on 1 of 4 pixels -> 25% mismatch
  const d = computeVisualDiff(a, b, 20);
  assert.equal(d.mismatchPct, 25);
  assert.equal(d.maxDelta, 60);
  assert.equal(d.meanAbsDiff, 5);
});

test("buildMeasureCacheKey distinguishes climb vs crawl actions and rejects function options", () => {
  const kClimb = buildMeasureCacheKey([{ x: 0, y: 0, action: "climb" }, { x: 100, y: 0, action: "climb" }], {});
  const kCrawl = buildMeasureCacheKey([{ x: 0, y: 0, action: "crawl" }, { x: 100, y: 0, action: "crawl" }], {});
  assert.ok(kClimb && kCrawl);
  assert.notEqual(kClimb, kCrawl);
  assert.equal(buildMeasureCacheKey([{ x: 0, y: 0 }, { x: 100, y: 0 }], { cost: () => 2 }), null);
});
