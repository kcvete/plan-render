# src/engine — render pipeline

Owner: **engine agent**. Contract: [`../../CONTRACTS.md#5-renderer-contract-srcengine`](../../CONTRACTS.md).

```ts
import { createRenderer, exportPngWith, setAssetProvider } from './engine';

const renderer = await createRenderer(doc);            // (doc, {preferWebGL?})
const { canvas } = await renderer.render(project, { dpi: 96 });
const blob = await exportPngWith(renderer, project, { dpi: 200 });
```

`sharedRenderer(doc)` is the same thing memoised per document, which is what
the app and every harness actually use — construction buckets 48k items and
spins up a WebGL context, so one per `render()` would dominate a session.

## Pipeline

```
background  →  layer 0 … layer n  →  grain + vignette  →  post grade
                  │
                  ├─ no effects, opacity 1  → painted straight onto the tile
                  └─ otherwise              → own buffer → effects → composite
```

| file | role |
| --- | --- |
| `renderer.ts` | orchestration, per-layer passes, tiling, caches, `createRenderer` / `sharedRenderer` / `PlanRenderer` |
| `layerPaint.ts` | the hot loop: run-batched `fill()` / `stroke()`, text, closed-path flags |
| `effects.ts` | feather, inner shadow, drop shadow, grain — mask algebra over a layer buffer |
| `blur.ts` | separable gaussian; WebGL2 backend + `ctx.filter` / box-blur fallback |
| `symbols.ts` | circle → tree sprite replacement, deterministic per item index |
| `background.ts` | paper / texture, plus the global grain + vignette overlays |
| `post.ts` | exposure / contrast / saturation / temperature, as `ImageData` maths |
| `tiles.ts` | tile and band planning with the effect padding margin |
| `png.ts` | streaming PNG encoder (`CompressionStream` → IDAT) |
| `export.ts` | `exportPngWith`, banded so a 200 dpi export never needs a full canvas |
| `assets.ts` | swappable texture/sprite provider + cache |
| `fallbackAssets.ts` | the engine's own procedural art, used until `src/assets` is injected |

## Assets

The engine never imports `src/assets/*`. It ships fallback art so it runs
standalone, and the integrator injects the real generators once:

```ts
import { generateTexture } from './assets/textures';
import { generateTreeSprites } from './assets/sprites';
import { setAssetProvider } from './engine';

setAssetProvider({ generateTexture, generateTreeSprites });
```

A texture tile always covers `TEXTURE_TILE_PT (512) × fill.scale` **page points**
whatever pixel size the provider returns, so a preset looks identical at 96 dpi
and at 200 dpi — only crispness changes. Pattern space is page space, which is
what keeps a texture from shifting between render tiles.

## Style semantics the engine settled

`src/types.ts` leaves a few things open; these are the readings the engine
implements (see the doc comments in `layerPaint.ts`).

* **`fill.mode: 'none'`** → the item's own PDF paint. Any other mode also fills
  source-*stroked* shapes, but only when the path encloses an area — otherwise
  the 43,642 open hatch segments on `skica hatchi` would each be filled.
* **`stroke.mode`** (additive, optional): `'source'` keeps the PDF's own stroke
  colour, `'color'` overrides. Unset infers: still `#000000` (the
  `defaultStroke()` value) reads as `'source'`, anything else as `'color'`. So an
  un-styled project reproduces the PDF, and a preset that only names a colour
  works without extra ceremony.
* **`stroke.width`** wins over `useSourceWidth` when it is `> 0`; presets in
  CONTRACTS §4 set a width without also clearing the flag.
* **Layer blend** is `fill.blend`, falling back to `stroke.blend`. A layer with
  no effects and `opacity: 1` paints straight onto the page, so its blend applies
  against everything underneath; a buffered layer composites with that blend.
* **`background.grain` / `background.vignette`** apply over the whole render
  (as `types.ts` documents), not just the paper.

## Tiling

Outputs above `maxTile` (default 8192) are cut into tiles that carry a padding
margin of `max(feather×3, shadow blur×3 + |offset|, sprite reach)` page points,
so effects that read outside a tile still stitch invisibly. `exportPng` goes
further and renders **full-width bands**, feeding them straight into the
streaming PNG encoder — 200 dpi of the sample (9361 × 6622) peaks at a few tens
of MB rather than demanding a 248 MB canvas.

## Two gotchas worth knowing about

Both were caught by the tiled-vs-untiled check, and both would have been
invisible in a single-canvas preview.

**WebGL and Canvas2D disagree about which way is up.** A texture uploaded from a
canvas has the canvas's *top* row at `v = 0`, but NDC `y = -1` is the *bottom* of
the drawing buffer — so a pass rendered straight to the default framebuffer comes
out mirrored, and `drawImage`ing it back keeps the mirroring. `blur.ts` flips
only the pass that lands on the canvas (`uFlipY`); intermediate FBO passes are
self-consistent. `scripts/engine-page.ts` asserts the centroid of a blurred
top-left blob stays top-left.

**A `CanvasPattern` must not be left to the browser to minify.** Chrome picks a
mip level from the destination surface, so the same texture resolves differently
in a 400 px export tile than in a 1400 px preview — a tiled render then stops
matching an untiled one. Textures are generated at roughly one texel per device
pixel (`textureSizeFor`), the global grain is scaled to 1:1 in device space, and
the layer grain is translated by the tile origin. Pattern space is otherwise page
space, so the page→device map differs between tiles only by an integer
translation and sampling is identical.

## Test

```
npm run test:engine          # boots vite + chromium, writes out/engine/*.png
npm run test:engine -- --headed
```

`scripts/engine-page.ts` holds the assertions (they need a real canvas, WebGL2
and `CompressionStream`); `scripts/engine-test.ts` drives them and fails the
process if any check fails.
