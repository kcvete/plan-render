# Plan Render — module contracts

This document is the working agreement between the modules of Plan Render, which
were built in parallel and still keep their boundaries. **`src/types.ts` is the
normative source**; this file explains the intent, the ownership boundaries, and
the facts about the sample plan that the styling work depends on.

Everything described here is built and shipping: `npm run typecheck` is clean and
`npm run build` produces the deployed app. The harnesses in `scripts/` —
`dump-layers`, `screenshot`, `test:engine`, `test:ui`, `test:pdf-export`,
`dxf-check` — all run end-to-end today.

> **On the visual target:** `samples/STYLE-NOTE.md` is authoritative and
> supersedes any "dark moody" wording in task prompts — the look is a *light*
> sage-on-white presentation render. See §6.


---

## 1. Ownership

| Path | Owner | Status |
| --- | --- | --- |
| `src/types.ts` | **core** | Frozen-ish. Additive changes welcome; announce breaking ones. |
| `src/core/pdfLayers.ts` | **core** | PDF → `PlanDocument`. Verified byte-exact against the sample. |
| `src/core/path.ts` | **core** | `PathData` helpers, flattening, circle detection. |
| `src/core/matrix.ts` | **core** | Affine helpers. |
| `src/core/loadPdf.ts` | **core** | Bytes → `PlanDocument`. |
| `src/core/project.ts` | **core** | Style defaults, sparse presets, sub-rules, clip, annotations, JSON import/export. |
| `src/core/labels.ts` | **core** | Text-label model, sanitiser, and the `labelBox()` geometry the painter and the hit test share. |
| `src/core/lru.ts` | **core** | Cost-bounded LRU. Dependency-free, because `src/engine` and `src/assets` both use it. |
| `src/core/pdfWorker.ts` | **core** | Browser worker + font/cmap URLs. |
| `src/engine/*` | **engine** | Renderer, layer compositing, effects, symbols, the annotation IR, PNG export. |
| `src/export/*` | **export** | Layered PDF (`pdfExport.ts`) and DXF (`dxfExport.ts` + `dxfWriter.ts`). §9. |
| `src/assets/*` | **assets** | Procedural textures + tree sprites, plus the user's imported art. |
| `src/ui/*` | **ui** | Panel, layer list, inspector, viewport, store + history, presets (incl. `moody`). |
| `src/main.ts` | **integrator** | The whole app wiring; owns the `window.planRender` shape (§7). |
| `src/assetWorker.ts` | **integrator** | Runs the `src/assets` generators off the main thread. Same code, same pixels. |
| `scripts/*` | **integrator** | Headless harnesses: screenshot, engine / UI / history checks, PDF and DXF checks. |

Do not edit files you do not own. If you need something from another module,
add it to `src/types.ts` (types only) and say so.

The one hard boundary is `src/engine` ↛ `src/assets`: the engine ships fallback
art and takes the real generators through `setAssetProvider` (§6). `src/export`
is downhill of both — it reads `src/core` and calls the engine for the rasters a
vector cannot express — and nothing imports *it* except `src/ui/topbar.ts`, by
dynamic `import()` so `pdf-lib` and `fflate` stay out of the entry chunk, and the
harnesses in `scripts/`.

---

## 2. Coordinate + colour conventions

* **Page points, y-down, origin top-left.** `pdfLayers` bakes the pdf.js page
  CTM into every coordinate, so a `PlanItem.path` is directly `Path2D`-able and
  needs only a uniform scale to reach output pixels. PDF's y-up space never
  escapes `src/core`.
* **`dpi` → scale:** `scale = dpi / 72`. 72 dpi = 1 px per page pt. The sample
  page is `3370 × 2384 pt`, so 200 dpi = `9361 × 6622 px`.
* **Colours are `#rrggbb` strings** everywhere (pdf.js already normalises Gray /
  CMYK / ICC / indexed to RGB hex). `null` means "this item does not paint that
  channel".
* **Line widths and dashes are already in page pt** — the CTM scale has been
  applied. `lineWidth === 0` means the PDF asked for the thinnest renderable
  line; draw it as one device pixel.
* **Alpha:** `fillAlpha` / `strokeAlpha` carry the PDF `ca` / `CA` constants.
  The sample uses `/GT127` (0.498), `/GT191` (0.749) and `/GT255` (1.0).

### `PathData`

Paths are a flat `Float32Array`, not an object array — the sample has ~48k paths
and millions of points, and an object per segment costs an order of magnitude
more memory.

```
[cmd, ...args, cmd, ...args, ...]
  0 MoveTo  x y
  1 LineTo  x y
  2 CurveTo x1 y1 x2 y2 x y     (cubic)
  3 QuadTo  x1 y1 x y
  4 Close
```

Use the helpers in `src/core/path.ts` rather than decoding by hand:

```ts
buildPath2D(data)            // -> Path2D
replayPath(data, ctx)        // replay onto any CanvasPath (incl. Path2D, ctx)
toPathSegments(data)         // -> readable PathSeg[] (debug / export)
pathBounds(data)             // control-point-hull Rect (never too small)
flattenPath(data, steps?)    // -> Float64Array of [x,y,...]
detectCircle(data, opts?)    // -> CircleInfo | null
```

---

## 3. `PlanDocument` — what core produces

```ts
interface PlanDocument {
  pageSize: { width; height; rotation };
  layers: PlanLayer[];              // in the PDF's own /Order
  items: PlanItem[];                // in content-stream paint order
  layerById: Map<string, PlanLayer>;
  stats: PlanStats;
}
```

`PlanItem` is documented field-by-field in `src/types.ts`. The parts that matter
downstream:

* `layerId` — the OCG object id (`"15R"`), or `NO_LAYER` (`'none'`) for content
  outside any `/OC … BDC` block.
* `kind` — `'fill' | 'stroke' | 'fillstroke' | 'text' | 'image'`.
* `isCircleLike` / `circle: {cx, cy, r, rx, ry, circularity}` — the hook for tree
  symbol replacement. Detected on both filled and stroked closed outlines,
  because CAD splits a tree into an outline on one layer and a hatch on another.
* `text` — string, bbox, and the run's **full glyph transform** (`text.matrix`).
  **We never re-render PDF glyphs**; the engine redraws labels from `text.str`
  with a system face. `matrix` maps *canvas text space* — em = 1 unit, `+x` along
  the baseline, **`+y` down** — onto page pt, and already carries `Tfs·Th`, the
  text rise, `Tm`, the page CTM and the y-flip that turns PDF's y-up glyph space
  into Canvas'. Draw under it (`ctx.transform(...)`, `font: "<em>px …"`,
  `fillText(str, 0, 0)`) and rotated/mirrored labels land exactly where pdf.js
  paints them; ignore it and every rotated run comes out flipped.
  `angle` / `mirrored` are conveniences derived from it.
* `image` — bbox + pdf.js `objId`. The sample has 6; nothing fetches the bitmaps
  yet. Treat as low priority.

### Iterating for rendering

```ts
import { paintOrder, styleFor } from './core/project';

for (const layerId of paintOrder(doc, project)) {
  const style = styleFor(project, layerId);
  if (!style.visible || style.opacity === 0) continue;
  for (const item of doc.items) {
    if (item.layerId !== layerId) continue;
    // ...
  }
}
```

Build a `Map<layerId, PlanItem[]>` once, at renderer construction — do not filter
47k items per layer per frame.

---

## 4. Styling model

`src/types.ts` is normative; this is a reader's summary of it. `LayerStyle` has
five blocks plus `visible` / `opacity` and two additive top-level fields:

```ts
fill:    { mode:'none'|'color'|'texture'|'pattern', color, textureId, scale, rotation,
           opacity, blend, tint, pattern?, tintMode? }
stroke:  { enabled, color, width, dash:number[], opacity, blend, useSourceWidth, mode? }
text:    { visible, mode:'source'|'color', color, opacity,
           fontFamily:'sans'|'serif'|'mono', sizeScale, upright,
           halo:{ enabled, color, width, opacity } }
effects: { feather, innerShadow:ShadowStyle, dropShadow:ShadowStyle, grain, grainScale }
symbols: { mode:'none'|'trees'|'forest', spriteSet, scale, scaleJitter, rotationJitter,
           positionJitter, shadow, seed, minRadius, maxRadius, colorFilter,
           minCircularity, density, minArea, floorOpacity }

fillOverride?: 'source' | 'closed' | 'all'
rules?:        LayerRule[]
```

Semantics the engine must honour:

* `fill.mode === 'none'` → use the item's own `fillColor` from the PDF. This is
  what makes an un-styled document render like the original. `'color'` overrides
  with `fill.color`; `'texture'` paints `textureId`, tinted towards `fill.color`
  by `fill.tint`.
* `fill.mode === 'pattern'` paints a procedural **vector hatch** — `PatternStyle`,
  one of `lines` / `crosshatch` / `dots` / `grid` / `brick` / `ansi31` / `ansi37`
  — instead of a bitmap tile. It is anchored to page coordinates exactly like a
  texture, so it neither swims when the view zooms nor changes density between
  the preview and a 200 dpi export, and it reuses the fill's own knobs: `color`
  is the ink, `opacity` the alpha, `blend` the composite, `scale` multiplies
  `spacing` and `rotation` is added to `angle`. Unset, `pattern` reads as
  `defaultPattern()`.
* `fill.tintMode` picks *how* `tint` applies `color` over a texture.
  `'palette'` (the default when unset) re-tints every texel the way
  `src/assets/raster.ts#retint` re-tints a recipe's palette — the target's
  hue/saturation/**lightness** are adopted and each texel keeps its offset from
  the tile's mean — so tinting towards white lightens the tile and keeps its
  contrast. `'hue'` is the older Canvas `'color'` composite, which preserves
  luminance and merely desaturates; it is kept because presets were authored
  against it.
* `stroke.useSourceWidth` → use `item.lineWidth`; otherwise `stroke.width`.
  `stroke.enabled === false` hides strokes entirely (the "hide" requirement).
  `stroke.mode` picks the colour source; left unset the engine infers it, so a
  stroke still at the default `#000000` reproduces the PDF's own colours and
  anything else overrides. Set it explicitly to force black.
* `fillOverride` decides which *stroke-only* paths a styled fill may fill:
  `'source'` (the default) only what the PDF filled plus paths that already
  enclose an area, `'closed'` also those whose endpoints are within
  `CLOSE_TOLERANCE_PT` (2 pt), `'all'` every one of them, auto-closing open
  polylines. This is not a detail — `območje` is a single stroke-only polyline,
  so the whole ground plane exists only under `'closed'`.
* `effects.feather` blurs the **layer's alpha**, not its colour — a soft edge on
  the composited layer, in page pt.
* `text.mode === 'source'` keeps the PDF's own text colour, `'color'` overrides.
  Labels paint as a `source-over` overlay on top of the layer's own geometry
  (never through `fill.blend`), so a multiplying ground texture cannot eat them —
  but they are still inside the layer's buffer, so a *later* layer can cover
  them. `halo` is a stroke behind the glyphs, in page pt. `text.upright` drops
  the rotation the PDF authored while keeping the run's position and size —
  `PlanTextInfo.matrix` is still the stored truth, this only changes the paint.
* `symbols.mode === 'trees'` replaces every item where `minRadius <= circle.r <=
  maxRadius` and (`colorFilter === null` or the item's `fillColor`/`strokeColor`
  is in `colorFilter`) with a sprite. The replaced item must **not** also be
  drawn normally. Core pre-flags circle-likeness at 0.9 (`isCircleLike`);
  `minCircularity` below that re-runs `detectCircle` at the lower threshold,
  which is how the sample's 798 hand-drawn crowns are found (§8).
* `symbols.mode === 'forest'` scatters sprites *inside* closed non-circular fill
  polygons instead — the only way a merged tree belt becomes canopy. `minRadius`
  / `maxRadius` are then the canopy size range rather than a filter, `density`
  is the crown spacing (`meanRadius × 2 ÷ density`, so >1 overlaps them into a
  closed canopy), `minArea` skips polygons too small to be a stand, and
  `floorOpacity` washes the replaced polygon in the shadow colour so the gaps
  between crowns read as shaded ground.
* All jitter is deterministic: seed the RNG with `symbols.seed` mixed with the
  item's `index`, so pan/zoom/re-export never reshuffles the trees.

### Colour sub-rules

`LayerStyle.rules` is an ordered list of `{ id, name, match, style }`. Each rule
claims the items its `match` selects — by paint kind, fill/stroke colour (within
`tolerance`, a fraction of the RGB cube's diagonal, default
`DEFAULT_RULE_TOLERANCE` = 0.08) and/or a radius window — and paints them with
`style` deep-merged over the layer's own. First match wins; items no rule claims
are painted by the base layer style. `style.rules` is ignored: rules do not nest.

This exists because one CAD layer routinely mixes several materials: `skica
hatchi` alone carries pink hatch strokes, pale-green area fills, the dark-green
tree belts and the filled tree discs (§8).

**Ordering.** A rule's pass is *not* simply appended after the base pass. The
renderer puts passes that draw straight onto the tile — no effects, opacity 1,
no symbols — back into the layer's own paint order, cut into runs at the points
where the owning rule changes, and merges adjacent runs that paint identically.
Passes that need a buffer keep the appended position (their effects are defined
over the whole pass) and act as barriers to the reordering. The guarantee that
follows is the one that matters: **adding a rule that does not change how its
items paint does not change a pixel**, and a rule that recolours changes only
what it claimed. See `passesFor` in `src/engine/renderer.ts`.

`Project` = `{ version: 1, name, styles: Record<layerId, LayerStyle>, background,
order: layerId[], post, layerNames?, clip?, assets?, annotations?, scale?,
recentColors? }`. Everything from `layerNames` on is additive — an older preset
file simply has none — so consumers go through the resolvers in
`src/core/project.ts` (`activeClip`, `resolveAnnotations`, `planScale`) rather
than reading those fields directly.

`clip` is the one that changes the shape of the whole render: it names a
boundary layer (by `layerName` in a preset, by `layerId` once concrete),
rasterises that layer's closed paths into a mask — under `FillOverride`
semantics, because a CAD site boundary is routinely a single *stroke-only*
polyline — and applies the mask to every pass `affectsLayers` selects
(`'fills'`, `'all'`, or an explicit list of `layerId` / layer name /
`name#ruleId`). Its `shadow` is cast by the mask itself, once, under the whole
stack, which is the thing a per-layer `dropShadow` on the boundary cannot do.

`layerNames` is a `layerId -> name` map written alongside the id-keyed `styles`
and `order`. Ids are pdf.js OCG object ids and only stable within one loaded
document, so an exported preset is re-keyed onto whatever PDF it is imported
into by `retargetProject(doc, project)`; the UI reports how many layers matched
(and warns when none did) rather than silently rendering everything at its
default style.

### Presets

Presets key on **layer name**, not layer id, because ids are per-file. Use
`src/core/project.ts`:

```ts
import { applyPreset, type Preset } from '../core/project';

export const moody: Preset = {
  name: 'Moody',
  // Light sage on white paper — see samples/STYLE-NOTE.md, §6 below.
  background: { mode: 'color', color: '#ffffff', vignette: 0, grain: 0.05 },
  // The plate is cut to the site boundary and floats on the paper.
  clip: { enabled: true, layerName: 'območje', mode: 'inside',
          feather: 6, fillOverride: 'closed' },
  layers: {
    // Start from "nothing paints"; each layer opts its own paint back in.
    '*': { stroke: { enabled: false }, fill: { mode: 'none' } },
    // The ground plane is the *boundary* layer, not the hatch layer — one
    // stroke-only closed polyline, so it needs 'closed' to fill at all (§8).
    'območje': { fillOverride: 'closed',
                 fill: { mode: 'texture', textureId: 'sage', color: '#96a67c',
                         tint: 0.42, scale: 1.2 } },
    'plastnice1m': { stroke: { enabled: true, color: '#f6f2e6', width: 0.55, opacity: 0.5 } },
    'vodotoki': { stroke: { enabled: true, mode: 'color', color: '#6b8193', width: 0.6 } },
    'vegetacija': { symbols: { mode: 'trees', spriteSet: 'broadleaf',
                               minRadius: 2.5, minCircularity: 0.58 } },
    'objekti': { fill: { mode: 'color', color: '#fbfaf7' } },
    // ...
  },
  order: ['območje', 'plastnice1m', 'skica hatchi', 'vodotoki', 'objekti',
          'skica', 'vegetacija'],
};

const project = applyPreset(doc, moody);   // -> concrete, id-keyed Project
```

`'*'` is applied to every layer first, then the name-specific patch. Merging is
deep; arrays replace wholesale. Import/export of a *concrete* project uses
`serializeProject` / `parseProject` (fills in every omitted field, throws on a
bad `version`).

**Everything a preset names a layer by is a name, including the furniture.**
`preset.clip.layerName` resolves through `resolveClipLayer`, and — since the
five-branch merge — `preset.annotations.legend.labels` / `.hidden` are re-keyed
by `applyPreset` too. A legend row's real key is `layerId` or
`layerId|#ruleId`, which a preset cannot know; write it as `"vegetacija"` or
`"skica hatchi#sh-forest"` and it is translated onto this document's OCG ids. A
key matching no layer name is passed through untouched, so a concrete project
reloaded from JSON (whose keys are already ids) still works.

```ts
annotations: {
  legend: {
    enabled: true,
    labels: { 'vegetacija': 'Individual trees', 'skica hatchi#sh-forest': 'Tree belt' },
    hidden: ['vodotoki', 'skica#sk-orange'],
  },
},
```

### Text labels

`AnnotationSettings.labels` is a list of {@link TextLabel}s — free notes the
user places on the sheet with the `A` tool, each with an optional leader line.
They live inside `annotations` on purpose: that is the one part of a project
already lowered to a shared vector IR (`src/engine/annotations.ts`), so a label
reaches the PNG, the layered PDF and the DXF without any of the three growing a
special case. A label is emitted as ordinary `AnnotPoly` / `AnnotCircle` /
`AnnotText` primitives; only `AnnotText.halo` is new, and only the canvas and
PDF back-ends honour it (a DXF `TEXT` entity has no such attribute).

The model, the sanitiser and — importantly — the **geometry** live in
`src/core/labels.ts`. `labelBox()` is what the painter derives the leader's
start point from *and* what `src/ui/viewport.ts` hit-tests against, so what you
can grab is exactly what you can see. It measures with the same `EM_WIDTH`
estimate the legend truncates by rather than with a canvas, because three
back-ends consume the IR and only one of them can measure a string.

### The `original` preset

`src/ui/presets.ts` exports an **empty** `Preset` under the id `original`:
`applyPreset(doc, original)` reduces to `createProject(doc, name)`, whose
defaults are the source-faithful ones. It is the answer to "what does this file
actually look like?", and the fallback for a PDF that has no OCGs at all —
where every *styling* preset reduces to its `'*'` entry and renders a blank
sheet, because there are no layer names for it to key on. `src/main.ts` detects
that case (`doc.layers.every(l => l.id === NO_LAYER)`), opens the file under
`original` instead, and says so in a banner with a "do it anyway" button.

---

## 5. Renderer contract (`src/engine/*`)

```ts
export class PlanRenderer implements Renderer;  // new PlanRenderer(doc, preferWebGL?)
export function sharedRenderer(doc, preferWebGL?): PlanRenderer;  // one per document
export function createRenderer(doc, {preferWebGL?}): Promise<Renderer>;  // explicit lifetime
export function exportPngWith(renderer, project, opts): Promise<Blob>;
```

`sharedRenderer` is what the app and both exporters use — it memoises one
renderer per `PlanDocument` so the raster and batch caches survive between
frames. `createRenderer` is the escape hatch for a caller that wants to
`dispose()` on its own schedule; the headless harnesses in `scripts/` use it.

PNG is the only output the engine writes itself. The layered-PDF and DXF writers
live in `src/export/*` and drive this same renderer for the parts a vector
cannot express — §9.

```ts
interface Renderer {
  readonly doc: PlanDocument;
  render(project, options): Promise<RenderResult>;
  renderTo(target, project, options): Promise<RenderResult>;
  dispose(): void;
}

interface RenderOptions {
  dpi: number;
  viewport?: { x; y; width; height };   // page pt; defaults to the whole page
  target?: HTMLCanvasElement | OffscreenCanvas;
  maxTile?: number;                     // default 8192
  preview?: boolean;                    // skip expensive effects while panning
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}
```

Requirements:

1. **Layer-at-a-time compositing.** Effects (`feather`, shadows, `grain`, layer
   `opacity`, `blend`) apply to the whole layer, so each styled layer is drawn
   into its own buffer and then composited. Layers with no effects and
   `blend: 'normal'`, `opacity: 1` may be drawn straight to the target — that
   fast path matters for the 43,642-stroke hatch layer.
2. **Tiling is mandatory above `maxTile`.** 200 dpi of this page is 9361 × 6622,
   past Chrome's 16384-px and ~256 MB canvas-area limits once you add per-layer
   buffers. Render in tiles with a padding margin of at least
   `max(feather, dropShadow.blur + |offset|) * scale` so effects don't seam, then
   stitch. `exportPngWith` must not allocate the full-size canvas when tiling —
   it works in bands and streams them into the PNG encoder.
3. **Never block the main thread for a whole export.** Yield between tiles and
   report `onProgress`; honour `signal`.
4. **Determinism.** Same `(doc, project, dpi, viewport)` → same pixels. Seed all
   noise from `project`/`style` seeds, never `Math.random()`.
5. **Preview path** should stay interactive at ~1000-px-wide viewports on this
   document. `preview: true` may drop `grain`, `innerShadow` and feather.
6. WebGL2 is preferred for blur/shadow at export sizes. `createBlurBackend`
   takes it when a `webgl2` context comes back and falls back to `ctx.filter` /
   a box blur otherwise; `preferWebGL: false` forces the Canvas2D path. The API
   above is the same either way.

---

## 6. Assets contract (`src/assets/*`)

Everything the built-in presets draw is **procedural and self-contained** — no
network, no binary files in the repo, no external images. The one exception is
art the *user* imports: still no network — the bytes come off their own disk —
but the pixels are theirs, so they live in IndexedDB keyed by content hash
(`src/assets/imported.ts`) rather than being synthesised from a seed.

```ts
export const generateTexture: GenerateTexture;
// ({ kind, seed, size, color? }) => Promise<ImageBitmap>

export const generateTreeSprites: GenerateTreeSprites;
// ({ set, seed, size, count }) => Promise<TreeSprite[]>
// TreeSprite = { canopy: ImageBitmap; shadow: ImageBitmap; radius: number }
```

* `BuiltinTextureId` = `'sage' | 'grass' | 'meadow' | 'sand' | 'water' | 'soil' |
  'gravel' | 'paper' | 'concrete' | 'canopy' | 'moody-green'`. `sage` is the one
  the reference render leans on; `moody-green` is for the optional dark variant.
* `TextureId` = `BuiltinTextureId | CustomAssetId`, where a `CustomAssetId` is
  the literal `custom:` plus the first 16 hex digits of the SHA-256 of the
  user's own image. Content addressing is the whole point: two projects that use
  the same PNG share one copy, and re-importing it on another machine resolves
  to the same id. A project references imported art by hash alone unless it is
  exported "with images", which inlines the source bitmaps into `Project.assets`
  as data URLs. `SeamlessMode` picks how such a bitmap is made to tile —
  `'blend'` (offset by half a tile, then heal the cross seam), `'mirror'`, or
  `'none'` for art that already tiles.
* Textures must **tile seamlessly** (wrap noise on a torus, or mirror) and
  `size` must be a power of two so WebGL can use `REPEAT`.
* `BuiltinSpriteSetId` = `'broadleaf' | 'conifer' | 'olive' | 'shrub' | 'mixed'`,
  and `SpriteSetId` widens it with `CustomAssetId` the same way. Canopy art is
  drawn centred with a soft alpha edge; `shadow` is a separate, blurrier blob the
  engine offsets underneath.
* Same `seed` → same bytes, every time.
* Cache by `(kind, seed, size, color)`; generation happens once per session.

### Style target

**`samples/STYLE-NOTE.md` is authoritative and supersedes any "dark moody"
wording in task prompts.** The look is *light*, not dark: a bright, airy,
printed-presentation feel on WHITE paper, with a slight grain and **no dark
vignette**. `samples/ref-final.png` is the target; `samples/ref-texture.png` is
the ground texture to emulate.

| element | target |
| --- | --- |
| background | white paper; soft drop shadow under the site boundary |
| ground (`sage`) | light sage/olive mottle, cloudy patches at two scales, fine grain, subtle scratches — **measured**: mean luminance 150–160 in open meadow with a standard deviation near 20 |
| trees | photographic top-down canopies, `#4f6a3a`–`#7a9a55`, highlight NW, soft offset shadow SE, varied sizes, clusters overlap naturally |
| water | slate blue-grey `#7f95a6` → `#5e7385`, darker at the edges, soft inner shadow |
| contours | thin warm-grey/white lines at 35–45% opacity, over the ground texture |
| buildings | white/pale, crisp outline, small drop shadow |
| paths/roads | light sandy `#d9cfae` strokes |
| fields/hatches | tan/sand `#d6c79a` fill at ~70% |

STYLE-NOTE's three sage colours (`#7f8c66` / `#9aa882` / `#b8c4a0`) name the
*hue*, not the *range*: end to end they span only 56 luminance units, and a
tile ramped across them comes out at a standard deviation of 5 — a flat wash
that no amount of extra noise structure can rescue, because the ramp has no
room for it. The recipe in `src/assets/textures.ts` keeps the hue and widens
the ramp to ~99 units, which is what lands the finished open meadow on the
measured figures above. Check it the way it was checked: crop a tree-free
patch of `out/demo-moody.png` and take the mean and standard deviation of
luminance.

One trap worth writing down. A texture *tile repeats*, and the lowest frequency
in it is the one that repeats legibly — the eye locks onto a big shape
recurring on a lattice long before it notices a small one. The first attempt at
a mottled ground put the amplitude on the period-3 cloud and produced a visible
chequerboard across the site. Broad weather has to come from a bigger tile
(`fill.scale`, which the Moody preset sets to 1.2 for `območje` — a 614 pt tile,
four repeats across the site rather than fourteen), not from a bigger amplitude
at the tile's own lowest frequency.

The preset targeting this **must still be named `moody`** in code (the screenshot
harness and existing wiring reference that id) even though its look is the light
sage style. The dark variant this section allowed for exists beside it as
`night`; `blueprint`, `paper` and `flat` are the other built-ins, and `original`
is the empty one (§4).

---

## 7. UI contract (`src/ui/*`)

```ts
export function createPlanPanel(cb: PlanPanelCallbacks): PlanPanel;
```

`PlanPanelCallbacks` and `PlanPanel` widen the minimum shapes below with the
members the shipped app needs (`onRender`, `onOpenFile`, `onPageChange`,
`onExportAllPresets`, `setHint`, `applyPresetById`, …); the bare `Panel` /
`PanelCallbacks` in `src/types.ts` remain the normative floor.

```ts
interface Panel {
  mount(root: HTMLElement): void;
  setDocument(doc: PlanDocument): void;
  setProject(project: Project): void;
  destroy(): void;
}

interface PanelCallbacks {
  onProjectChange(project: Project): void;
  onExport(dpi: number): void;
  onPresetImport(project: Project): void;
}
```

* The panel **owns no state** — it renders `Project` and emits a new `Project`.
  Treat `Project` as immutable; emit a copy.
* Layer rows show `layer.name` and `layer.itemCount`, and reorder `project.order`.
* Preset import/export goes through `serializeProject` / `parseProject`.
* Also export the built-in presets — `moody`, `night`, `blueprint`, `paper`,
  `flat`, `original`, plus the `presets` / `presetOptions` / `presetById`
  registry — as `Preset` objects from `src/ui/presets.ts`, so
  `scripts/screenshot.ts` can apply them headlessly.
* Continuous controls (sliders) should debounce/rAF-coalesce `onProjectChange`;
  the renderer re-render is the expensive part.

`src/main.ts` must keep exposing `PlanRenderApi` (declared there, next to the
`window.planRender = api` that installs it):

```ts
window.planRender = {
  open(source: string | ArrayBuffer, opts?: { preset?: string | null }): Promise<void>;
  applyPreset(name: string): Promise<void>;
  exportPng(dpi: number): Promise<string>;          // data: URL
  exportAllPresets(dpi: number): Promise<number>;   // one PNG per preset, zipped
  setPage(page: number): Promise<void>;             // multi-page PDFs, 1-based
  importProject(json: string): Promise<void>;
  render(): Promise<number>;                        // full-quality repaint, ms
  fit(): void;
  clearCaches(): void;                              // drop the raster + geometry caches
  undo(): Promise<boolean>;
  redo(): Promise<boolean>;
  sealHistory(): void;                              // close the coalescing group
  saveNow(): Promise<void>;
  savedProject(): Promise<string | null>;
  recentSessions(): Promise<{ hash; name; savedAt; hasThumb }[]>;
  clearSessions(): Promise<void>;
  readonly pageCount: number;
  readonly pageIndex: number;
  readonly labels: readonly unknown[];
  readonly doc: PlanDocument | null;
  readonly project: Project | null;
  readonly ready: boolean;                          // true once a frame is painted
  readonly presetIds: string[];
  readonly timings: Timings;                        // load / render / export, for perf.ts
  readonly profile: unknown;                        // last frame's stage breakdown
  readonly history: { canUndo; canRedo; index; length; undoLabel; redoLabel };
  readonly sessionState: string;                    // 'restored' when reopened from the store
  profileSync: boolean;                             // flush after each stage so `profile` is attributable
};
```

URL parameters `src/main.ts` honours on boot: `?sample=1` (load the sample),
`?preset=<id>` (open it under that preset; `original` = none), `?page=<n>`
(open that sheet), `?fresh=1` (ignore and do not write the session store).

This is a contract, not a convenience: `screenshot`, `ui-check`, `history-test`,
`perf`, `tune`, `rule-order-check` and `custom-texture-check` all drive the app
through it — `screenshot` touches nothing else at all, and the ones that do click
real controls still read their results back from here. Additive changes are fine;
removing or renaming a member breaks a harness.

---

## 8. The sample plan — verified facts

`samples/tloris.pdf`, BricsCAD 25.2.07, 1 page, `3370 × 2384 pt`, scale 1:500,
all vector. Extraction is **exact**: every count below was cross-checked against
an independent tokenizer run over the raw (Flate-decoded) content stream.

* 52,238 operator-list ops, 631 `/OC … BDC` blocks, 631 `EMC`.
* 47,957 items = 47,807 paths + 144 text runs + 6 images.
* 9 paths are clip-only (`W n`) and are dropped (`stats.skipped`).

| Layer (OCG) | id | items | stroke | fill+stroke | text | img | circles | dominant colours |
| --- | --- | --: | --: | --: | --: | --: | --: | --- |
| `skica` | 5R | 1,529 | 1,369 | 16 | 144 | 0 | 8 | stroke `#000000` ×1102, `#f8991e` ×280 (orange field hatch), fill `#000000` ×157 |
| `Ceste_obm_Buffer` | 6R | 13 | 13 | 0 | 0 | 0 | 0 | `#000000`, `#c8c92d` |
| `KN_SLO_STAVBE__ExportFeature` | 7R | 9 | 9 | 0 | 0 | 0 | 0 | `#000000` |
| `vodotoki` (streams) | 8R | 95 | 9 | 86 | 0 | 0 | 0 | `#0001ff` |
| `suhozidi_kartirani` | 9R | 17 | 0 | 17 | 0 | 0 | 0 | `#000000` |
| `območje` (boundary) | 10R | 1 | 1 | 0 | 0 | 0 | 0 | `#000000` |
| `skica hatchi` | 11R | 43,958 | 43,642 | 310 | 0 | 6 | 292 | stroke `#d19cc7` ×43,642 (pink hatch); fill `#6da33e` ×214, `#436426` ×95, `#afd9aa` ×7 (meadow) |
| `plastnice1m` (contours) | 12R | 312 | 312 | 0 | 0 | 0 | 15 | `#c0c0c0` |
| `suhozidi` (dry walls) | 13R | 139 | 0 | 139 | 0 | 0 | 0 | `#000000` |
| `objekti` (buildings) | 14R | 13 | 13 | 0 | 0 | 0 | 0 | `#000000` |
| `vegetacija` | 15R | 1,871 | 1,871 | 0 | 0 | 0 | 292 | `#436426` |

**Read this before writing the Moody preset — the layer names are misleading:**

* The **contour lines are `plastnice1m`** — only 312 long grey (`#c0c0c0`)
  polylines, not tens of thousands. Style these as the faint light contour
  overlay.
* The **43,642 pink (`#d19cc7`) strokes are hatching on `skica hatchi`**, not
  contours. This is by far the heaviest layer; it is also where the green area
  fills live.
* A **tree is drawn twice**: a stroked outline on `vegetacija` (292 circles,
  `#436426`) *and* a matching filled circle on `skica hatchi`. Symbol replacement
  should run on one of them and suppress the other, or the sprite will sit on top
  of a hard green disc.
* `vodotoki` is the water/stream layer, but its colour in the file is pure blue
  `#0001ff`; the slate-blue in the reference is a styling choice, not source data.
* `objekti` (13 strokes) are the buildings — pale/white with a soft drop shadow
  in the reference.

Circle-like path census (page pt radii):

| where | n | radius |
| --- | --: | --- |
| `vegetacija` (stroked outlines) | 292 | 2.8 – 25.3 (mean 13.6) |
| `skica hatchi` fill `#6da33e` | 214 | 2.8 – 14.2 (mean 9.4) |
| `skica hatchi` fill `#436426` | 78 | 25.3 exactly (a repeated block) |
| `plastnice1m` | 15 | 0.5 – 15.4 — **false positives**, small closed contour rings |
| `skica` | 8 | 1.4 – 124.6 — mixed |

Set `symbols.minRadius` / `maxRadius` (and `colorFilter`) to keep the contour
rings out.

### Three more facts the census above does not show

These are not in the table because none of them is a *count of items* — each is
a property the extractor's own flags miss — and each one decides a preset.

* **798 of the trees are not circles.** `vegetacija` holds 292 outlines core
  flags as circle-like (circularity ≥ 0.9) and another **798** hand-drawn
  crowns at circularity **0.64 – 0.80**, bbox 18.5 – 41.9 pt. They are two
  thirds of the plan's individual trees and they are invisible to
  `symbols.mode: 'trees'` unless `minCircularity` is lowered — the Moody preset
  uses 0.58.
* **The perimeter tree belts are 17 merged polygons, not overlapping circles.**
  On `skica hatchi`, the `#436426` fills split into 78 circle-like discs
  (25.3 pt, the repeated block above) and **17 non-circular fills of
  9,500 – 97,749 pt²**. Every one of the 17 clears a 4,000 pt² `minArea`. No
  `'trees'` rule will ever touch them; only `symbols.mode: 'forest'` turns them
  into canopy.
* **The pond is on `skica`, not on `vodotoki`.** The sample's only real water
  body is a single `fillstroke` item in `#2776bb`, 127 × 173 pt at
  (1981, 853) — on the base sketch layer. `vodotoki` holds the stream
  *centrelines*, in pure blue `#0001ff`, and contains no `#2776bb` at all. A
  preset that only styles `vodotoki` renders the pond as a faint tan blob under
  `skica`'s own fill.

`Ceste_obm_Buffer` is worth one more line: all 13 items are stroke-only
polylines with half-bbox 1, 2, 2, 2, 2, 4, 4, 6, 23, 371, 733, 1,025 and
1,236 pt, and **none of them closes** — the three long ones leave a 1,690 pt
gap. `fillOverride: 'all'` is what turns the short buffers into filled gravel
corridors; the long ones have to stay strokes, or auto-closing spans the gap
with a 2,472 × 1,415 pt wedge hanging off the south-west corner.

---

## 9. Export contract (`src/export/*`)

PNG is the engine's own business (§5). The other two deliverables — a **layered
PDF** and a **DXF** — live here, because each is a second *serialisation* of the
styled document rather than another way to draw it. Both are reached by dynamic
`import()` from `src/ui/topbar.ts`, so `pdf-lib` and `fflate` never enter the
entry chunk.

```ts
// src/export/pdfExport.ts
export function exportLayeredPdf(doc, project, opts?): Promise<Blob>;
export function exportLayeredPdfReport(doc, project, opts?): Promise<PdfExportReport>;
export const ANNOTATION_LAYER_NAME = 'Annotations';

// src/export/dxfExport.ts
export function exportDxf(doc, project, opts?): Promise<DxfExportResult>;
export function exportDxfZip(doc, project, opts?): Promise<{ blob; result; filename }>;
export const renderLayerImageWithEngine: LayerImageRenderer;
```

### Layered PDF

The point is what survives the trip into Illustrator or AutoCAD. Every CAD layer
is recreated as an optional-content group carrying its **original name**, with
its content inside an `/OC … BDC … EMC` block, so the layer panel there lists
`plastnice1m`, `vegetacija`, `skica hatchi`, … exactly as the source did; and
strokes, filled outlines and labels go out as real path and text operators
(`m l c h`, `w`, `d`, `RG`, `Tj`), not pixels.

A layer is expanded into the same passes the renderer paints — the base style
plus one per `LayerStyle.rules` entry (§4) — and each pass lands in one of three
modes:

| mode | what gets written |
| --- | --- |
| `vector` | fills + strokes + text as PDF operators |
| `hybrid` | textures/sprites as one raster image, strokes still vectors |
| `raster` | one image — the pass has effects that bleed past its geometry |

That per-pass split is what lets a layer keep its linework and labels live while
one rule inside it (the pond's water texture and inner shadow, say) goes out as
a small raster. `opacity` and `blend` are deliberately *not* baked in: a pass is
rendered at opacity 1 in `normal` blend and re-composited through an `ExtGState`
(`/ca`, `/CA`, `/BM`), inside a transparency-group form XObject so a group
opacity behaves the way the renderer's pass buffer does rather than fading each
path separately. Coordinates need no conversion — the page content opens with
`1 0 0 -1 0 H cm` and every page-pt value below it is written unchanged.

`PdfExportOptions.dpi` (default 150) sets the resolution of the *embedded
rasters* only; the linework is resolution-free. `maxRasterPixels` (default
24 Mpx) drops a layer's raster dpi instead of letting eleven 62-Mpx images into
one file. `exportLayeredPdfReport` returns the per-layer
mode / `vectorRuns` / `rasterPixels` breakdown that `npm run test:pdf-export`
asserts on.

### DXF

`exportDxf` writes an AutoCAD 2018 (`AC1032`) ASCII drawing — the "give it back
to the CAD" half of the tool.

| source | DXF |
| --- | --- |
| OCG layer | `LAYER` table entry (colour `62`+`420`, linetype, lineweight, transparency, frozen/off) |
| colour class inside a layer | `<layer>__<rrggbb>` sub-layer |
| stroked path | `LWPOLYLINE` per subpath (closed flag preserved) |
| filled path | `HATCH`, `SOLID` pattern, one boundary loop per subpath |
| Bézier | flattened within `flattenTolerance` pt, or one cubic `SPLINE` per segment |
| detected circle | `CIRCLE` |
| text run | `TEXT` / `MTEXT` redrawn from `text.str` — never the PDF glyphs |
| textured fill / tree sprites | per-layer PNG + `IMAGE` entity + `IMAGEDEF` |

Layers are split by colour because §8's central fact — one OCG mixes several
materials — is fatal here: a single DXF layer for `skica hatchi` could not be
frozen without losing the meadows along with the 43,642 pink hatch strokes. Each
distinct *resolved* colour (resolved through the sub-rules, so an item a rule
claimed is coloured by that rule's style) becomes its own sub-layer, and the
entities on it are BYLAYER.

Units are paper by default: `1 pt = 25.4/72 mm`, `scaleDenominator` (500 for the
sample's M 1:500) turns paper into ground, `units` picks `'mm'` or `'m'`.
`Project.clip` is dropped on the way out — a clip cuts the *composite*, which a
vector entity cannot carry, and a CAD deliverable wants the drawing whole.
`includeHiddenStrokes` recovers linework the style switched off onto a frozen
`<layer>__hidden` sub-layer; it is off by default because under the Moody preset
that is the difference between a 3,000-entity file and a 47,000-entity one.

The vector half touches no DOM: rasters come from an injected
`LayerImageRenderer` (`renderLayerImageWithEngine` is the engine-backed one), so
`npm run dxf` regenerates `samples/tloris.dxf` under Node with no canvas at all.
`dxfWriter.ts` is the serialiser underneath — real handles on every record,
owner back-pointers, the `BLOCK_RECORD` / `*Model_Space` pair, the `CLASSES`
records `IMAGE` needs, a proper `OBJECTS` section — and it writes reals at a
fixed six decimal places so the same input yields byte-identical output, which
is §5's determinism rule applied to text.

---

## 10. Commands

```
npm run dev            # copies pdf.js fonts/cmaps, then vite
npm run typecheck      # tsc --noEmit  — keep this clean
npm run build
npm run dump-layers    # per-layer counts + colours for samples/tloris.pdf
npm run dump-layers -- other.pdf --json
npm run screenshot     # boots vite + chromium -> out/demo.png
npm run screenshot -- --preset moody --dpi 150 --out out/moody.png
npm run test:text      # label transforms + crops vs a pdf.js render -> out/crop-text*.png
npm run test:engine    # the engine assertions (scripts/engine-page.html) in chromium
npm run test:ui        # shortcuts, the Original preset, labels, pages -> out/port/
npm run test:history   # undo/redo + the session store
npm run test:pdf-export # export the layered PDF in chromium, then re-open it with
                       #   pdf.js -> out/export.pdf + out/export-check.png
npm run dxf            # samples/tloris.pdf -> samples/tloris.dxf, + round-trip asserts
npm run dxf-check      # render that DXF with a third-party reader -> out/dxf-check.svg
npm run rule-order-check # the §4 guarantee: a no-op sub-rule changes no pixel
npm run custom-texture # imported-texture round trip: import -> tile -> ground layer
npm run preview-assets # every texture + sprite set, tiled 2x2 -> out/assets.png
npm run perf           # interactive profile: extraction, a frame, drag/pan/zoom (PERF.md)
npm run tune           # fast edit -> look loop: the live canvas at fit + two zooms
npm run tile-blur      # tiled vs single-canvas at 200 dpi -> out/tile-blur/ (see PERF.md)
```

### pdf.js wiring notes

* `#pdfjs` is a package-`imports` alias: `pdfjs-dist/legacy/build/pdf.mjs` under
  Node (the modern build touches `DOMMatrix` at module scope and throws), plain
  `pdfjs-dist` in the browser. **Import pdf.js as `'#pdfjs'`, never directly.**
* The browser worker is wired with
  `new Worker(new URL('pdfjs-dist/build/pdf.worker.mjs', import.meta.url), {type:'module'})`
  in `src/core/pdfWorker.ts`, which Vite rewrites in both dev and build.
* `standard_fonts/` and `cmaps/` are copied to `public/pdfjs/` by
  `scripts/copy-pdfjs-assets.ts` (`predev` / `prebuild`); `public/pdfjs` is
  gitignored.
* pdf.js ≥ 5 emits one `OPS.constructPath` per painted path carrying
  `[paintOp, [Float32Array], minMax]`. `getOperatorList()` uses the null
  optimizer, so ops arrive unmerged and in stream order — that is what makes the
  `/OC` attribution exact.
