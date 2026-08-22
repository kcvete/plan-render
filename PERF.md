# Interactive performance

Methodology: `npx tsx scripts/perf.ts [--gpu] [--dpr 2]` (Playwright, headless
Chromium, 1680×1050 CSS viewport, `samples/tloris.pdf`, Moody preset). It reports:

- **full frame** — `window.planRender.render()` (full-quality, median of 3), plus a
  per-stage breakdown taken with `profileSync` on (the renderer forces a GPU flush
  after every stage so time is attributed to the stage that did the work — without
  that, Chrome's deferred 2D canvas bills everything to the first pixel readback,
  which is the post-grade pass).
- **slider drag** — 21 `input` events 50 ms apart on the first slider of the
  `območje` layer (opacity): frames actually painted during/after the drag, worst
  main-thread stall (rAF gap), time to settle.
- **pan** — 20 pointer moves 30 ms apart; **zoom** — 10 wheel ticks 40 ms apart.
  "took" is wall time for the gesture (ideal ≈ 600 / 400 ms); longer means input
  was blocked by rendering.

`--gpu` uses the machine's Metal GPU (what a user sees); the default swiftshader is
the same software GPU `scripts/screenshot.ts` uses. `--dpr 2` is a Retina window.

## Before (commit 954a416 + profiling hooks only)

PDF extraction: 1.3–1.5 s (GPU runs), 3.1–3.8 s (swiftshader runs; CPU contended).

| metric | swiftshader @1× | GPU @1× | GPU @2× |
| --- | --- | --- | --- |
| full frame, median | 3780 ms | 81 ms | 124 ms |
| …with per-stage flush | 895 ms | 125 ms | 232 ms |
| slider drag: frames painted / worst stall / settle after | 1 / 4052 ms / 4178 ms | 1 / 200 ms / 227 ms | 1 / 161 ms / 290 ms |
| pan (20 moves): wall / frames / worst stall | 72.3 s / 21 / 3994 ms | 2361 ms / 21 / 87 ms | 2994 ms / 21 / 134 ms |
| zoom (10 ticks): wall / frames / worst stall | 26.0 s / 10 / 3649 ms | 2022 ms / 10 / 629 ms | 2033 ms / 10 / 657 ms |

Per-stage breakdown, GPU @2× (3360×2100 device px), full-quality Moody frame:

| stage | ms | note |
| --- | --- | --- |
| skica hatchi (11R) paint | 40 | 43,958 items replayed into Path2D every frame |
| plastnice1m (12R) paint | 27 | 312 long contour polylines, replayed every frame |
| vegetacija (15R) paint | 10 | 292 sprites |
| effects (8 buffered layers) | ~41 | drop shadows / feather / inner shadow / grain |
| layer composites (8) | ~50 | full-size drawImage + flush each |
| global grain overlay | 31 | |
| post grade | 27 | getImageData + per-pixel loop + putImageData |

What the profile says:

1. **Every pan/zoom frame is a full re-render** (21 moves → 21 full frames). At 2×
   that is ~140 ms per move (7 fps) and the gesture itself is stretched from 600 ms
   to 3 s because input is blocked.
2. **Zoom stalls 630–660 ms** — each wheel tick lands on a new texture-size bucket
   (`textureSizeFor`) and regenerates 2048² procedural textures + tree sprites.
3. **Slider drag gives no live feedback**: the store coalesces continuous edits
   (90 ms) *and* the viewport debounces every `project` event (110 ms, reset on each
   input), so a drag paints exactly one frame — after the user lets go.
4. About 77 ms of every frame is pure JS geometry replay that does not depend on the
   view transform; ~90 ms is effects + compositing of layers whose style did not
   change.
5. On swiftshader the 3.7 s frame is almost entirely the post-grade's pixel readback
   from a GPU canvas; the actual drawing is ~0.9 s. (The screenshot harness runs on
   swiftshader, so its "preview 3.9 s" mostly measures that readback.)

## After

Same script, same machine. Exports are **byte-identical** to before
(`cmp out/before/demo-moody.png out/demo-moody.png` and the Flat export both match —
the export path does not use the raster cache and the worker runs the same generator
code, so no blur-downscale or other approximation was introduced).

| metric | swiftshader @1× | GPU @1× | GPU @2× |
| --- | --- | --- | --- |
| full frame, same view (cached layers), median | 3083 ms | **23 ms** (was 81) | **59 ms** (was 124) |
| full frame, cold (caches cleared) | 4280 ms | 93 ms | 118 ms |
| slider drag: frames painted / worst stall / settle after | 1 / 3877 ms / trailing frame later | **12 / 28 ms / 151 ms** | **12 / 61 ms / 142 ms** |
| pan (20 moves): wall / full renders / worst stall | 932 ms / 1 / 4415 ms | **782 ms / 1 / 32 ms** | **820 ms / 1 / 76 ms** |
| zoom (10 ticks): wall / worst stall / crisp frame after | 552 ms / 3782 ms / 3.9 s | **567 ms / 58 ms / 167 ms** | **555 ms / 110 ms / 219 ms** |

Reading the GPU columns (what a user on a Mac sees):

- Pan and zoom now run at input rate: the gesture wall time equals the ideal
  (600 / 400 ms + Playwright overhead) and each move costs one `drawImage` of the
  last frame. One crisp render follows ~150 ms after the gesture stops.
- A slider drag paints ~12 live frames per second-long drag with no stall over
  65 ms, instead of one frame after release.
- Zoom no longer stalls on texture/sprite synthesis (630–660 ms → ≤110 ms); the
  exact-resolution textures arrive from a worker ~1 s later and trigger one more
  quiet repaint.
- A full frame on the same view is 2–3.5× cheaper because buffered layers whose
  style did not change are composited from cache and geometry batches are reused.

swiftshader is unchanged in absolute terms: its frame is dominated by the
post-grade's `getImageData` readback on a software GPU (not touched — it is the
determinism-critical integer grade). The adaptive throttle means a slow machine
renders at most one live frame per ~2× its own frame cost during a drag.

## What changed

Engine (`src/engine`):

- `layerPaint.ts`: `paintLayerItems` split into `buildLayerBatches` (pure JS,
  `Path2D` per paint run) + `paintLayerBatches` (flush). Same batching, same order.
- `renderer.ts`: per-layer **batch cache** (keyed by fill/stroke/symbol style +
  hairline scale when strokes are on) and per-layer **raster cache** for buffered
  layers (keyed by full style JSON + view geometry + asset resolutions; 320 MB
  budget; only the single-canvas interactive path opts in — export tiles never
  touch it). `allowStaleTextures` render option + `lastStaleAssets` promise;
  `profileSync` / `lastProfile` diagnostics; `clearLayerCache()`.
- `assets.ts`: `peekTexture` / `peekTreeSprites` — any ready resolution of an
  asset, closest first, for interactive frames.

App (`src/main.ts`, new `src/assetWorker.ts`):

- Renders go to an off-screen back buffer; pan/zoom repaint by transforming it
  and schedule a crisp render 150 ms after the gesture stops. In-flight renders
  are aborted via `AbortSignal`; a frame that lands after the view moved is
  shown transformed rather than snapping back.
- Procedural textures and sprites are generated in a module Worker (same
  `generateTextureData` / `generateTreeSpriteData` code → identical pixels), with
  in-thread fallback.
- Interactive renders use the freshest store project (the coalesced
  `onProjectChange` lags a drag by 90 ms).

UI (`src/ui/viewport.ts`, logic only — no layout/preset changes):

- Style-edit repaints are throttled (leading + trailing) instead of debounced,
  so a drag produces live frames; the gap adapts to the last frame's cost.

Not done, and why:

- Blur at reduced resolution (e): the WebGL blur already downsamples above
  σ = 18 px and effects total ~40 ms per *cold* frame at 2×; with the raster cache
  they rerun only for the edited layer. Not worth a pixel change.
- Rasterisation in a worker (f): would need `Path2D`, patterns, sprites and the
  WebGL blur moved across a thread boundary — a large refactor for ~60 ms of
  remaining cold-frame work. Asset synthesis (the actual stall) is in a worker.
- Post-grade readback cost on software GPUs — determinism-critical integer maths.

Tooling: `scripts/perf.ts` (this methodology), `window.planRender.profile`,
`.profileSync`, `.clearCaches()`.
