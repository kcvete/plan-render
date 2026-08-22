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

Tooling: `npm run perf` = `scripts/perf.ts` (this methodology),
`npm run tune` (fast preset look-loop screenshots),
`npm run rule-order-check` (does adding a sub-rule move unrelated pixels?),
`window.planRender.profile`,
`.profileSync`, `.clearCaches()`.

## After the five-branch merge, methodology fixed (2026-08-22)

Same script and machine. Two methodology fixes went in with this measurement, so
the numbers below are not comparable to a run of the *old* `scripts/perf.ts`:

- The warm-frame sample now waits for the panel re-layout **and** takes two
  warm-up renders before measuring. Applying a preset rebuilds the inspector
  (much bigger now: colour sub-rule cards, a Text section), and an interactive
  render is allowed to paint with a stale texture/sprite resolution and repaint
  when the exact one lands. The old three-sample window landed squarely on both
  transients and reported 76 ms for what is a 25 ms steady-state frame.
- `src/ui/viewport.ts` no longer recomputes the device-pixel ratio per frame as
  `canvas.width / stage.clientWidth`. `stage.clientWidth` is an integer that
  flaps by a pixel as the panel's content settles; `resize()` correctly ignores
  such a flap, but the live ratio still moved `dpi` by ~0.1%, which changed
  `geom.scale` and missed **every** buffered layer's raster-cache entry. Two
  alternating stage widths re-rasterised the whole frame on every other render:
  a measured 102 ms warm frame, against 22 ms before the merge. The ratio is now
  pinned to whatever `resize()` last used for the canvas bitmap.

| metric (GPU @1×) | pre-merge `1110997` | after the merge |
| --- | --- | --- |
| full frame, same view, caches warm | 18–20 ms | **25–28 ms** (+40%) |
| full frame, cold (caches cleared) | 79–81 ms | **111–113 ms** (+38%) |
| slider drag: frames / worst stall | 12 / 29–31 ms | 12–13 / **74–79 ms** |
| pan (20 moves): wall / worst stall | 765–830 ms / 33–42 ms | 773–849 ms / 71–74 ms |
| zoom (10 ticks): wall / crisp after / settle | 562–583 / 173–180 / ~25 ms | 566–583 / 193–206 / **1.0–1.1 s** |

**The warm frame is 40% slower — over the 25% budget — and that is not a bug.**
Two merged features buy it:

- The Moody preset now paints **19 passes, not 11**. Agent 1's colour sub-rules
  split `skica hatchi` into four materials, `skica` into three and `vodotoki`
  and `Ceste_obm_Buffer` into two each. Nine of the 19 are buffered, so each is
  a full-viewport `drawImage` per frame even on a cache hit, and four of the new
  ones are direct passes whose geometry is replayed every frame.
- `vegetacija` plants **~1,090 sprites, not 292**: agent 2's `minCircularity`
  0.58 picks up the 798 hand-drawn crowns the core's 0.9 flag misses. That layer
  has no effects, so it is direct and repaints every frame (2–3 ms).

What was already clawed back while integrating: the dpr pin above (102 → ~28 ms),
skipping passes that ended up with zero items (`passesFor`), dropping a
`sh-meadow` rule that bought one buffered pass for a single 2 pt item, and
taking `sh-sage` off `multiply` (a blended pass costs a separate full-viewport
blend and, over 214 small discs, looked identical).

The zoom settle (25 ms → ~1.05 s) is the remaining soft spot: a new zoom bucket
now has to synthesise sprites for **two** consumers at different sizes
(`vegetacija` at radius ≈ 48 pt, the `sh-forest` scatter at 22 pt) instead of
one. The gesture itself is unaffected — it still runs at input rate and the
crisp frame still lands ~200 ms after the wheel stops; it is the quiet
exact-resolution repaint behind it that arrives a second later.

Next lever, if the warm frame needs to come back down: let the raster cache
serve *unbuffered* passes too. It would take `12R` (312 contour polylines,
5–8 ms) and `15R` (the 1,090 sprites) off the per-frame path, but only for
passes whose items all paint `source-over` — buffering changes the result for
anything else.

## Pulling the warm frame back under 20 ms (2026-08-22)

That next lever, taken — plus the zoom settle. Same script, same machine
(`npx tsx scripts/perf.ts --gpu`, 1680×1050 @dpr 1, Moody). Three runs each
side, because a single warm-frame median moves by 20% between runs on a
laptop GPU; the ranges are what to read.

| metric (GPU @1×) | before (`5581c60`) | after |
| --- | --- | --- |
| full frame, same view, caches warm | 31 / 32 / 40 ms | **16 / 17 / 21 ms** |
| full frame, cold (caches cleared) | 103 / 119 / 144 ms | 114 / 118 / 132 ms |
| slider drag: frames / worst stall | 12 / 34–45 ms | 12 / **21–23 ms** |
| pan (20 moves): wall / worst stall | 788–974 ms / 70–82 ms | 774–820 ms / 68–85 ms |
| zoom (10 ticks): wall / crisp after | 557–624 / 195–241 ms | 567–575 / 192–204 ms |
| zoom: quiet settle after the crisp frame | 25 / **548 / 667 ms** | **23 / 24 / 28 ms** |

Per-stage breakdown of the warm frame, with the profiling flush on (which
serialises the GPU, so these sum to more than the frame):

| pass | before | after |
| --- | --- | --- |
| `12R` plastnice1m — 312 contour polylines | 8 ms paint | 0 paint + 1 composite |
| `11R#sh-hatch` — 43,642 strokes | 5 ms paint | 0 paint + 1 composite |
| `5R` skica — 1,248 items + 144 labels | 4 ms paint | 0 paint + 2 composite |
| `15R` vegetacija — 1,090 sprites | **24 ms paint** | 0 paint + 1 composite |
| whole tile, flushed | 106 ms | 32 ms |

### What changed

**The raster cache now serves unbuffered passes.** `renderTileInto` used to
paint a pass with no effects straight onto the tile, on the reasoning that
this is the cheapest thing available. It stopped being true when `vegetacija`
started planting 1,090 sprites: 24 ms of `drawImage` per frame, against ~1 ms
for the single full-viewport `drawImage` a cached raster costs. Four passes are
now promoted; the rest still paint direct, because a composite is not free and
most passes here are under a millisecond.

Two constraints shaped it:

* **Only `source-over`.** `over` is associative, so painting a pass onto
  transparency and compositing the result is exactly painting it onto the tile.
  Any other blend is defined against what is already underneath, and an empty
  buffer is not that. `paintsSourceOver` checks the two blend fields, which is
  sufficient — text, sprites and the forest floor all paint `source-over`
  unconditionally.
* **The decision is an estimate, not a measurement.** Timing each pass and
  promoting the expensive ones breaks `render(p) === render(p)`: 8-bit
  compositing rounds, so the first frame after a promotion differs from the one
  before it by a least significant bit here and there, and the engine test
  hashes two consecutive renders precisely to catch that. So promotion is a
  pure function of the pass — path words, plus sprites and text runs converted
  to the same currency — decided before the first frame and never revisited.
  Export tiles buffer promoted passes too, and simply discard the buffer; that
  is what keeps a tiled render and a single-shot one agreeing (the per-layer
  tiling check's mean delta actually *improved*, 0.086 → 0.006).

**The zoom settle is back to ~25 ms.** The cause was the one the previous
section named, with a detail it got wrong. A new zoom bucket queued sprite
synthesis for two consumers — `vegetacija` at an effective canopy radius of
39 pt, the `sh-forest` scatter at 29 pt. Those are only 1.38× apart, not the
octave the earlier note implied, but that is enough to straddle a rung of the
power-of-two ladder at four of nine sampled zoom levels; and their
`symbols.seed`s differed, so they were **two cache entries at every zoom level
regardless of size**. That is the part that actually cost the second.

Rather than batch the two jobs, they are now *one* job. `spriteSizeFor`
quantises the canopy radius onto a 4× ladder before it reaches the bitmap
size, which puts both in the same band at every zoom; and the Moody preset
gives `sh-forest` the same `symbols.seed` as `vegetacija`. A sprite set is
cached by `(set, seed, size, count)`, so both changes are needed and together
they collapse the pair into a single entry — which also settles "make sure
they don't evict each other", since there is only one of them. Verified across
the whole scale range:

```
pxPerPt   vegetacija                  sh-forest                   same?
0.3       broadleaf|20240521|32|14    broadleaf|90731|32|14       NO     ← before
1.0       broadleaf|20240521|128|14   broadleaf|90731|64|14       NO
2.78      broadleaf|20240521|256|14   broadleaf|90731|256|14      NO
0.3       broadleaf|20240521|32|14    broadleaf|20240521|32|14    yes    ← after
1.0       broadleaf|20240521|128|14   broadleaf|20240521|128|14   yes
2.78      broadleaf|20240521|512|14   broadleaf|20240521|512|14   yes
```

The cost is a sprite set up to twice the resolution a small-canopy preset
strictly needs — memory, not quality, and the 512² cap still bounds it.

### What did not improve, and why

* **The cold frame is unchanged** (103–144 → 114–132 ms). It is the same work
  plus four buffer allocations and four composites; the promotion only pays
  from the second frame on. That is the intended trade.
* **Pan is unchanged.** It was already running at input rate — a pan repaints
  by transforming the last back buffer, so it never reaches `renderTileInto`.
* **The post grade is now the largest single stage** (11–12 ms of the flushed
  frame). It is `getImageData` + a per-pixel integer loop + `putImageData`, and
  the integer maths is the determinism guarantee. Moving it to the GPU would
  mean giving that up, or reproducing it exactly in a shader.
* **DXF layer rasters got slower on purpose** (~18 s → ~28 s for `skica hatchi`
  at 150 dpi). See `MAX_IMAGE_PX` in `src/export/dxfExport.ts`: the raster is
  now recovered a band at a time, which trades that time for a peak that is
  actually the ~320 MB the cap claims rather than ~670 MB.

## After the clip + annotations merge (2026-08-22)

The clip + hatch, imported-assets, history and annotation branches merged onto
the tuned baseline above, then the Moody preset re-tuned so the plate is cut to
the site boundary. Same script and machine (`npx tsx scripts/perf.ts --gpu`,
1680×1050 @dpr 1, Moody).

| metric (GPU @1×) | target (previous section) | after the merge |
| --- | --- | --- |
| full frame, same view, caches warm | 16 / 17 / 21 ms | **14 / 15 / 20 ms** |
| full frame, cold (caches cleared) | 114 / 118 / 132 ms | 100 / 111 / 112 ms |
| slider drag: frames / worst stall | 12 / 21–23 ms | 12 / 29–30 ms |
| pan (20 moves): wall / worst stall | 774–820 ms / 68–85 ms | 878 ms / 79 ms |
| zoom: quiet settle after the crisp frame | 23 / 24 / 28 ms | 24 ms |

The warm frame did not regress despite every pass now being clipped, and the
reason is worth recording: **a clipped pass is a buffered pass**, and a buffered
pass is exactly what the raster cache serves. Moody's `affectsLayers` names ten
of the eleven layers, so all but `vegetacija` are promoted into the cache and
the warm frame is seventeen `drawImage` calls plus the grade — the per-stage
breakdown shows `paint 0` on every row. The clip mask itself is cut once per
tile and shared by every pass on it (`clipMaskEntry`), so it is not seventeen
masks either.

What did get slower is the **slider drag** (21–23 → 29–30 ms worst stall). A
drag edits one layer, and that layer's raster is now a clipped one: the mask has
to be re-applied to the pass after its effects on every frame the style changes.
It is still well inside a frame budget at input rate, and no stall exceeded
100 ms.

The **cold frame is unchanged to slightly better** (114–132 → 100–112 ms).
Building the mask costs one extra full-viewport rasterise, and clipping removes
roughly as much painting as it adds — everything outside the boundary is still
drawn, but into a buffer that is then masked, and the layers that used to run
edge to edge (the 43k hatch strokes, the contours) no longer pay for the paper
beyond the plate at composite time.

## Tiled vs single-canvas in blurred areas (2026-08-22)

A render above `maxTile` (8192 px by default) is cut into tiles, and the
question is whether the seams show. `npm run test:engine` has always asserted
they do not — but at **30 dpi over the whole sheet**, where a blur sigma is a
couple of pixels and any drift hides inside the antialiasing. So the check was
re-run where people actually export: `npm run tile-blur` drives
`scripts/engine-page.html`'s second entry point (`window.engineTest.tileBlur()`)
over a 1200 × 900 pt window at **200 dpi** — 3333 × 2500 px, several tiles wide
at `maxTile 1024` — and does it twice: once with the preset's blur on
(`effects.feather`, inner/drop shadows, the clip feather and its site shadow),
once with every one of them switched off.

| 200 dpi, 3333 × 2500 px window | max Δ | mean Δ | px over Δ16 | of the window |
| --- | --- | --- | --- | --- |
| `maxTile 1024`, blur **on** | 26 | 0.0110 | 142 | 0.0017 % |
| `maxTile 1024`, blur **off** | 20 | 0.0056 | 4 | 0.0000 % |
| `maxTile 512`, blur **on** | 26 | 0.0129 | 143 | 0.0017 % |
| `maxTile 512`, blur **off** | 22 | 0.0074 | 5 | 0.0001 % |

**Blur is the cause, and the amount is 142 pixels in 8.3 million.** Switching
the blur off drops the affected count by ~35× and leaves only the handful of
antialiasing pixels a tiled render has always differed by. Halving the tile —
twice as many seams — does not move the number, which says the drift is *not*
proportional to seam length.

### Why it happens

`BlurBackend.blurInto` blurs at a reduced resolution once the sigma passes
`MAX_SIGMA_PER_LEVEL` (18 px): it minifies by `level`, blurs, and magnifies
back (`src/engine/blur.ts`). At 200 dpi a 9 pt drop shadow is a 25 px sigma, so
`level` is 2 and the path is live. The minification grid is anchored to the
**tile buffer's** origin — `lw = round(w / level)` over the padded tile — not to
the page. Two tiles covering the same blurred edge therefore sample opposite
2 × 2 phases, and the magnified result differs by a fraction of a level on that
edge. `out/tile-blur/blur-on-diff.png` (amplified ×8) shows exactly that: a
faint tracery on the feathered polygon boundaries and one faint band on the
seam, nothing else.

### Why it is not fixed

The fix is real and known — anchor the downsample grid to the page by offsetting
the source read by `tileOriginPx mod level`. It is not a hundred lines. It
means adding an origin to the `BlurBackend.blurInto` contract, honouring it in
*both* back-ends (a texel offset in the WebGL2 blit pass, and the `ctx.filter` /
box-blur path in the Canvas2D fallback, which has no equivalent knob and would
need its own minification), and threading it through all six call sites in
`effects.ts` and `clip.ts` — each of which blurs a *scratch* buffer whose
relationship to the page differs (a mask, an inverted mask, an offset shadow).
That is the hottest path in the engine, and the payoff is 142 pixels at Δ26/255
on a feathered edge, which no eye and no printer resolves.

Recorded rather than fixed. Re-measure with `npm run tile-blur` if a future
preset pushes sigmas much higher (`level` 4 and 8 exist), or if the Canvas2D
fallback ever becomes the default back-end — its blur is a different
approximation and this measurement does not cover it.
