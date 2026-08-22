# src/assets — procedural textures and sprites

Owner: **assets agent**. Contract: [`../../CONTRACTS.md#6-assets-contract-srcassets`](../../CONTRACTS.md).

The built-in art is generated in-process from a seeded integer hash — no
network, no binary assets committed, no `Math.random()`. The same request always
produces the same bytes.

The one exception is art the *user* imports (`imported.ts`): still no network —
the bytes come off their disk — but the pixels are theirs, so they live in
IndexedDB, keyed by content hash, and get their own section below.

## Files

| File | What it holds |
| --- | --- |
| `rng.ts` | Integer avalanche hashes, `mulberry32`, the `Rng` helper, `seedFromString`. |
| `noise.ts` | **Tileable** value/Perlin noise, fBm, Worley, domain warping. Hand-written, no deps. |
| `raster.ts` | Colour maths (hex ↔ RGB, HSL re-tinting, 3-stop ramp), scalar-field ops (wrapping box blur, wrapping line stamps), and the `ImageBitmap`/canvas bridge. |
| `textures.ts` | The 11 `BuiltinTextureId` recipes + registry/cache. |
| `sprites.ts` | The 4 tree families (+ `mixed`) + registry/cache. |
| `imported.ts` | **User-supplied** textures and sprite sets: IndexedDB store, seamless processing, project embedding. |
| `index.ts` | Public surface — import from here. |

## Public API

```ts
import { getTexture, getTreeSprites, pickSprite } from './assets/index.ts';

const ground = await getTexture('sage');                  // 1024² seamless ImageBitmap
const water  = await getTexture('water', { color: '#6d8496' });
const trees  = await getTreeSprites('mixed', { count: 16 });
const sprite = pickSprite(trees, style.symbols.seed, item.index);
```

* **Contract entry points** — `generateTexture(req)` / `generateTreeSprites(req)`
  take the exact `TextureRequest` / `SpriteRequest` shapes from `src/types.ts`.
  `getTexture` / `getTreeSprites` are the shorthand wrappers.
* **Canvas2D** — `getTextureCanvas(id, opts)` returns a cached canvas, which is
  what `ctx.createPattern(…, 'repeat')` wants.
* **DOM-free cores** — `generateTextureData()` / `generateTreeSpriteData()`
  return raw `{width, height, data}` RGBA buffers and run under Node too. This
  is what `scripts/preview-assets.ts` uses; it is also the right entry point for
  a worker that wants to transfer bytes.
* **UI metadata** — `TEXTURE_INFO` and `SPRITE_SET_INFO` carry labels,
  descriptions and swatch colours for the layer panel;
  `getTextureThumbnail(id, px)` renders a swatch.
* Everything is cached by its full request key. `clearTextureCache()` /
  `clearSpriteCache()` release it.

## Imported art (`custom:<hash>`)

A `TextureId` / `SpriteSetId` is either a built-in id or `custom:` + the first 16
hex digits of the SHA-256 of the uploaded bytes. `imported.ts` owns those:

```ts
const ref = await importTexture(file, { seamless: 'blend' });   // -> custom:ab12…
await getTexture(ref.id, { size: 1024 });                       // resolves it
```

* **Content-addressed.** Re-importing the same bytes updates the existing record
  rather than making a second copy, and a project file can name art by hash.
* **Stored in IndexedDB** (`plan-render-assets`): the original blob, a square
  power-of-two ≤1024 tileable version, a 96 px thumbnail, the name and the
  seamless mode. Browsers with storage blocked fall back to a session-only map.
* **Seamless modes.** `'blend'` (default) offsets the image by half a tile — which
  makes the wrap an exact slice of the interior — and then heals the cross seam
  that lands in the middle by diffusing the mismatch out over a feathered band.
  `'mirror'` mirrors one quadrant into four. `'none'` uses the image as-is.
  `npm run custom-texture` scores `samples/ref-texture.png` at **1.04 / 1.01 ×**
  under `'blend'` and **0.00 ×** under `'mirror'`, on the same scale the table
  below uses.
* **Sprite sets** trim the transparent border, centre the art in a 256² square,
  take each canopy radius from the *equivalent-area* radius of its own alpha, and
  optionally synthesise a squashed, blurred ground shadow.
* **Main thread only.** `src/assetWorker.ts` declines `custom:` ids: resolving one
  is a `drawImage`, not a synthesis, and a second IndexedDB connection in the
  worker would buy nothing. See the header of `imported.ts`.
* **Unknown ids never throw.** `parseProject` keeps a well-formed `custom:` id and
  the generator degrades to `sage` / `broadleaf` with a console warning if the
  hash is not in this browser; when the file later arrives, the store broadcasts
  a change event and every cache drops its `custom:` entries.

## Guarantees

* **Seamless.** Noise wraps on a torus (lattice lookups are taken modulo an
  integer period), sine terms use integer coefficients, and scratch/fibre stamps
  wrap modulo the tile. Nothing is mirrored or edge-blended.
  `npm run preview-assets` prints a per-texture *seam score* — the mean
  absolute difference across the wrap edge over the mean difference between
  ordinary neighbours. All eleven sit at 0.9–1.1, i.e. the wrap edge is
  statistically indistinguishable from the interior.
* **Power of two.** `size` is rounded to the nearest power of two so WebGL can
  use `REPEAT`.
* **Deterministic.** Same `(kind, seed, size, color)` → identical bytes. Sprite
  variant `i` is seeded from `(seed, i)`, so raising `count` never reshuffles
  the variants already in use.
* **Resolution-independent.** Tile-space features (cloud scale, ripples,
  pebbles) scale with the tile; pixel-space detail (grain, grit, fibres) keeps
  its physical size at any `size`.

## Performance

A 1024² tile takes roughly 0.6–1.0 s, because each recipe splits into a
`coarse` pass evaluated on a 384² grid and bilinearly upsampled, a cheap
per-pixel `fine` pass, and a `detail` stamping pass. Evaluating everything
per pixel took ~8 s per tile. Generation is lazy and cached, so a session pays
this once per texture actually used; move it to a worker if it ever shows.

## Preview

```
npm run preview-assets
npm run preview-assets -- --size 512 --hero water --out out/water.png
```

Writes `out/assets.png` (every texture tiled 2 × 2, plus every sprite family
over the sage ground with its shadow offset and a dashed ring showing the
reported `radius`) and `out/assets-hero.png` (a 1:1 512 px window centred on the
hero tile's wrap corner). Runs under plain Node — no browser, no canvas; the
PNG writer is `zlib` + CRC32 at the bottom of the script.
