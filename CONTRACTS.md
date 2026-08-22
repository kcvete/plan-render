# Plan Render — module contracts

This document is the working agreement between the agents building Plan Render in
parallel. **`src/types.ts` is the normative source**; this file explains the
intent, the ownership boundaries, and the facts about the sample plan that the
styling work depends on.

Everything here is already compiling: `npm run typecheck` is clean, and
`npm run dump-layers` / `npm run screenshot` both run end-to-end today.

> **On the visual target:** `samples/STYLE-NOTE.md` is authoritative and
> supersedes any "dark moody" wording in task prompts — the look is a *light*
> sage-on-white presentation render. See §6.


---

## 1. Ownership

| Path | Owner | Status |
| --- | --- | --- |
| `src/types.ts` | **core (done)** | Frozen-ish. Additive changes welcome; announce breaking ones. |
| `src/core/pdfLayers.ts` | **core (done)** | PDF → `PlanDocument`. Verified byte-exact against the sample. |
| `src/core/path.ts` | **core (done)** | `PathData` helpers, flattening, circle detection. |
| `src/core/matrix.ts` | **core (done)** | Affine helpers. |
| `src/core/loadPdf.ts` | **core (done)** | Bytes → `PlanDocument`. |
| `src/core/project.ts` | **core (done)** | Style defaults, sparse presets, JSON import/export. |
| `src/core/pdfWorker.ts` | **core (done)** | Browser worker + font/cmap URLs. |
| `src/engine/*` | **engine agent** | Renderer, layer compositing, effects, symbols, PNG export. |
| `src/assets/*` | **assets agent** | Procedural textures + tree sprites. |
| `src/ui/*` | **ui agent** | Layer panel, style controls, presets (incl. `moody`). |
| `src/main.ts` | **integrator** | Currently a stub; keep the `window.planRender` shape. |
| `src/devPreview.ts` | **integrator** | Temporary raw-vector preview. Delete once the engine lands. |
| `scripts/screenshot.ts` | **integrator** | Works today; wire it to `applyPreset` / `exportPng`. |

Do not edit files you do not own. If you need something from another module,
add it to `src/types.ts` (types only) and say so.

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
fromPathSegments(segs)       // inverse
pathBounds(data)             // control-point-hull Rect (never too small)
flattenPath(data, steps?)    // -> Float64Array of [x,y,...]
countSubpaths(data)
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

`LayerStyle` (see `src/types.ts`) has five blocks plus `visible` / `opacity`:

```ts
fill:    { mode:'none'|'color'|'texture', color, textureId, scale, rotation, opacity, blend, tint }
stroke:  { enabled, color, width, dash:number[], opacity, blend, useSourceWidth }
text:    { visible, mode:'source'|'color', color, opacity,
           fontFamily:'sans'|'serif'|'mono', sizeScale,
           halo:{ enabled, color, width, opacity } }
effects: { feather, innerShadow:ShadowStyle, dropShadow:ShadowStyle, grain, grainScale }
symbols: { mode:'none'|'trees', spriteSet, scale, scaleJitter, rotationJitter,
           positionJitter, shadow, seed, minRadius, maxRadius, colorFilter }
```

Semantics the engine must honour:

* `fill.mode === 'none'` → use the item's own `fillColor` from the PDF. This is
  what makes an un-styled document render like the original. `'color'` overrides
  with `fill.color`; `'texture'` paints `textureId`, tinted towards `fill.color`
  by `fill.tint`.
* `stroke.useSourceWidth` → use `item.lineWidth`; otherwise `stroke.width`.
  `stroke.enabled === false` hides strokes entirely (the "hide" requirement).
* `effects.feather` blurs the **layer's alpha**, not its colour — a soft edge on
  the composited layer, in page pt.
* `text.mode === 'source'` keeps the PDF's own text colour, `'color'` overrides.
  Labels paint as a `source-over` overlay on top of the layer's own geometry
  (never through `fill.blend`), so a multiplying ground texture cannot eat them —
  but they are still inside the layer's buffer, so a *later* layer can cover
  them. `halo` is a stroke behind the glyphs, in page pt.
* `symbols.mode === 'trees'` replaces every item where `isCircleLike` and
  `minRadius <= circle.r <= maxRadius` and (`colorFilter === null` or the item's
  `fillColor`/`strokeColor` is in `colorFilter`) with a sprite. The replaced item
  must **not** also be drawn normally.
* All jitter is deterministic: seed the RNG with `symbols.seed` mixed with the
  item's `index`, so pan/zoom/re-export never reshuffles the trees.

`Project` = `{ version: 1, name, styles: Record<layerId, LayerStyle>, background,
order: layerId[], post, layerNames? }`.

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
  background: { mode: 'color', color: '#ffffff', vignette: 0, grain: 0.03 },
  layers: {
    '*': { stroke: { enabled: false } },
    'skica hatchi': { fill: { mode: 'texture', textureId: 'sage', opacity: 0.95 } },
    'plastnice1m': { stroke: { enabled: true, color: '#f4f1e8', width: 0.6, opacity: 0.4 } },
    'vodotoki': { fill: { mode: 'color', color: '#7f95a6' } },
    'vegetacija': { symbols: { mode: 'trees', spriteSet: 'mixed', minRadius: 2.5 } },
    'objekti': { fill: { mode: 'color', color: '#fbfaf7' } },
    // ...
  },
  order: ['skica hatchi', 'plastnice1m', 'vodotoki', 'vegetacija', 'objekti'],
};

const project = applyPreset(doc, moody);   // -> concrete, id-keyed Project
```

`'*'` is applied to every layer first, then the name-specific patch. Merging is
deep; arrays replace wholesale. Import/export of a *concrete* project uses
`serializeProject` / `parseProject` (fills in every omitted field, throws on a
bad `version`).

---

## 5. Renderer contract (`src/engine/*`)

```ts
export const createRenderer: CreateRenderer;   // (doc, {preferWebGL?}) => Promise<Renderer>
export const render: RenderFn;                 // (doc, project, {dpi, viewport}) => Promise<RenderResult>
export const exportPng: ExportPng;             // (doc, project, opts) => Promise<Blob>
```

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
   stitch. `exportPng` must not allocate the full-size canvas when tiling.
3. **Never block the main thread for a whole export.** Yield between tiles and
   report `onProgress`; honour `signal`.
4. **Determinism.** Same `(doc, project, dpi, viewport)` → same pixels. Seed all
   noise from `project`/`style` seeds, never `Math.random()`.
5. **Preview path** should stay interactive at ~1000-px-wide viewports on this
   document. `preview: true` may drop `grain`, `innerShadow` and feather.
6. WebGL2 is preferred for blur/shadow at export sizes; Canvas2D is an
   acceptable first implementation as long as the API above is unchanged.

---

## 6. Assets contract (`src/assets/*`)

Everything is **procedural and self-contained** — no network, no binary files in
the repo, no external images.

```ts
export const generateTexture: GenerateTexture;
// ({ kind, seed, size, color? }) => Promise<ImageBitmap>

export const generateTreeSprites: GenerateTreeSprites;
// ({ set, seed, size, count }) => Promise<TreeSprite[]>
// TreeSprite = { canopy: ImageBitmap; shadow: ImageBitmap; radius: number }
```

* `TextureId` = `'sage' | 'grass' | 'meadow' | 'sand' | 'water' | 'soil' |
  'gravel' | 'paper' | 'concrete' | 'canopy' | 'moody-green'`. `sage` is the one
  the reference render leans on; `moody-green` is for the optional dark variant.
* Textures must **tile seamlessly** (wrap noise on a torus, or mirror) and
  `size` must be a power of two so WebGL can use `REPEAT`.
* `SpriteSetId` = `'broadleaf' | 'conifer' | 'olive' | 'shrub' | 'mixed'`.
  Canopy art is drawn centred with a soft alpha edge; `shadow` is a separate,
  blurrier blob the engine offsets underneath.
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
| ground (`sage`) | light sage/olive mottle, base `#9aa882`, cloudy patches `#b8c4a0` / `#7f8c66`, fine grain, subtle scratches |
| trees | photographic top-down canopies, `#4f6a3a`–`#7a9a55`, highlight NW, soft offset shadow SE, varied sizes, clusters overlap naturally |
| water | slate blue-grey `#7f95a6` → `#5e7385`, darker at the edges, soft inner shadow |
| contours | thin warm-grey/white lines at 35–45% opacity, over the ground texture |
| buildings | white/pale, crisp outline, small drop shadow |
| paths/roads | light sandy `#d9cfae` strokes |
| fields/hatches | tan/sand `#d6c79a` fill at ~70% |

The preset targeting this **must still be named `moody`** in code (the screenshot
harness and existing wiring reference that id) even though its look is the light
sage style. A separate dark variant may be added as `night`.

---

## 7. UI contract (`src/ui/*`)

```ts
export const createPanel: CreatePanel;   // (callbacks) => Panel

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
* Also export the built-in presets (at minimum `moody`) as `Preset` objects from
  `src/ui/presets.ts`, so `scripts/screenshot.ts` can apply them headlessly.
* Continuous controls (sliders) should debounce/rAF-coalesce `onProjectChange`;
  the renderer re-render is the expensive part.

`src/main.ts` must keep exposing:

```ts
window.planRender = {
  open(source: string | ArrayBuffer): Promise<void>;
  applyPreset?(name: string): Promise<void>;
  exportPng?(dpi: number): Promise<string>;   // data: URL
  readonly doc: PlanDocument | null;
  readonly project: Project | null;
  readonly ready: boolean;                     // true once a frame is painted
};
```

`scripts/screenshot.ts` drives exactly this and degrades gracefully while
`applyPreset` / `exportPng` are still missing.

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

---

## 9. Commands

```
npm run dev            # copies pdf.js fonts/cmaps, then vite
npm run typecheck      # tsc --noEmit  — keep this clean
npm run build
npm run dump-layers    # per-layer counts + colours for samples/tloris.pdf
npm run dump-layers -- other.pdf --json
npm run screenshot     # boots vite + chromium -> out/demo.png
npm run screenshot -- --preset moody --dpi 150 --out out/moody.png
npm run test:text      # label transforms + crops vs a pdf.js render -> out/crop-text*.png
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
