/**
 * Asset plumbing: a swappable provider plus a cache.
 *
 * The engine never imports `src/assets/*` directly — that module is owned by
 * another agent and may lag or change. Instead the integrator injects it once:
 *
 * ```ts
 * import { generateTexture } from './assets/textures';
 * import { generateTreeSprites } from './assets/sprites';
 * import { setAssetProvider } from './engine';
 *
 * setAssetProvider({ generateTexture, generateTreeSprites });
 * ```
 *
 * Until then the engine's own {@link generateTextureFallback} /
 * {@link generateTreeSpritesFallback} are used, so the renderer always works
 * standalone.
 *
 * Generation is cached by `(kind, seed, size, colour)` — a 2048² sage tile is
 * ~150 ms to synthesise and must happen once per session, not once per tile.
 */

import { LruCache } from '../core/lru';
import type { AssetProvider, FillStyle, SpriteRequest, TextureRequest, TreeSprite } from '../types';
import { createCanvas, get2d, resetCtx } from './canvas';
import { clamp01 } from './color';
import { generateTextureFallback, generateTreeSpritesFallback } from './fallbackAssets';
import { hashString } from './rng';

const fallbackProvider: AssetProvider = {
  generateTexture: generateTextureFallback,
  generateTreeSprites: generateTreeSpritesFallback,
};

let provider: AssetProvider = fallbackProvider;

/**
 * Byte budgets. Every zoom bucket and every style edit that changes a texture
 * request mints a new key, so these must be bounded: at export scale a single
 * tile is 2048² × 4 = 16 MB, and the sample has eleven layers.
 *
 * Evicted bitmaps are dropped, not `close()`d: a `Prepared` from a render still
 * in flight may point at one, and closing it would throw mid-frame. Dropping
 * the reference is what bounds the growth; the GC does the rest.
 */
const TEXTURE_CACHE_BYTES = 192 * 1024 * 1024;
const SPRITE_CACHE_BYTES = 96 * 1024 * 1024;

const textureCache = new LruCache<Promise<ImageBitmap>>({
  maxCost: TEXTURE_CACHE_BYTES,
  maxEntries: 64,
  minEntries: 4,
});
const spriteCache = new LruCache<Promise<TreeSprite[]>>({
  maxCost: SPRITE_CACHE_BYTES,
  maxEntries: 24,
  minEntries: 2,
});

/** Install the real `src/assets` implementation (or part of it). */
export function setAssetProvider(next: Partial<AssetProvider>): void {
  provider = {
    generateTexture: next.generateTexture ?? fallbackProvider.generateTexture,
    generateTreeSprites: next.generateTreeSprites ?? fallbackProvider.generateTreeSprites,
  };
  clearAssetCache();
}

/** True while the engine is still using its own built-in art. */
export function usingFallbackAssets(): boolean {
  return provider === fallbackProvider;
}

export function clearAssetCache(): void {
  textureCache.clear();
  spriteCache.clear();
}

/**
 * Imported art (`custom:<hash>`) is the one asset whose pixels can change
 * without the request changing: importing, re-tiling or deleting a file leaves
 * the id — and therefore the cache key — exactly as it was. `src/assets`
 * broadcasts a plain DOM event when its store changes, because the engine may
 * not import that module (`CONTRACTS.md` §1) and this is the one channel that
 * needs no dependency in either direction. Built-in keys are left alone: they
 * are deterministic in `(kind, seed, size, colour)`.
 *
 * Without this, a texture that fell back to `sage` while its hash was unknown
 * would stay `sage` for the rest of the session once the file finally arrived.
 */
const ASSETS_CHANGED_EVENT = 'plan-render:imported-assets-changed';
const CUSTOM_PREFIX = 'custom:';

function dropImportedEntries(): void {
  for (const [key] of [...textureCache.entries()]) {
    if (key.startsWith(CUSTOM_PREFIX)) textureCache.delete(key);
  }
  for (const [key] of [...spriteCache.entries()]) {
    if (key.startsWith(CUSTOM_PREFIX)) spriteCache.delete(key);
  }
}

if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener(ASSETS_CHANGED_EVENT, dropImportedEntries);
}

/**
 * Noise seed for one pass's fill texture.
 *
 * Seeded per *pass*, so two colour sub-rules on one layer get different
 * mottling. It lives here rather than in the renderer because the legend has to
 * ask for the identical instance: a chip is meant to be a sample of the area it
 * names, and a different seed makes it a different piece of cloth.
 */
export function passTextureSeed(passKey: string): number {
  return hashString(passKey) ^ 0x51ed;
}

export function getTexture(req: TextureRequest): Promise<ImageBitmap> {
  const key = `${req.kind}|${req.seed}|${req.size}|${req.color ?? ''}`;
  let entry = textureCache.get(key);
  if (!entry) {
    entry = provider.generateTexture(req).catch((err: unknown) => {
      textureCache.delete(key);
      throw err;
    });
    const promise = entry;
    void promise.then((bitmap) => readyTextures.set(promise, bitmap), () => undefined);
    textureCache.set(key, entry, req.size * req.size * 4);
  }
  return entry;
}

/**
 * An already-generated texture of this kind/seed/colour at *any* resolution,
 * or `null`. Used for interactive frames, where a stale mip level beats a
 * synchronous regeneration stall. Prefers the size closest to `req.size`.
 */
export function peekTexture(req: TextureRequest): ImageBitmap | null {
  const prefix = `${req.kind}|${req.seed}|`;
  const suffix = `|${req.color ?? ''}`;
  let best: ImageBitmap | null = null;
  let bestDist = Infinity;
  for (const [key, value] of textureCache.entries()) {
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    const ready = readyTextures.get(value);
    if (!ready) continue;
    const size = Number(key.slice(prefix.length, key.length - suffix.length));
    const dist = Math.abs(Math.log2(size) - Math.log2(req.size));
    if (dist < bestDist) {
      bestDist = dist;
      best = ready;
    }
  }
  return best;
}

/** Resolved bitmaps, so {@link peekTexture} can answer synchronously. */
const readyTextures = new WeakMap<Promise<ImageBitmap>, ImageBitmap>();
const readySprites = new WeakMap<Promise<TreeSprite[]>, TreeSprite[]>();

/**
 * Has *this exact request* already been generated?
 *
 * The stale-asset loop in `renderer.prepare` needs a termination condition, and
 * "the bitmap I got back is `req.size` wide" is not one. A provider is only
 * asked for a size; nothing in the contract promises it hands that size back,
 * and two implementations already do not — an imported tile is stored at ≤1024
 * (`assets/imported.ts`) and a recipe rounds to a power of two. Ask an unlucky
 * provider for a size it will not produce and the render asks again the moment
 * the "exact" asset lands, forever: repaint, still not `size`, repaint.
 *
 * So the question is asked about the *cache*, not about the pixels. Once the
 * exact key has resolved there is nothing better to wait for, whatever width it
 * came back at, and the loop ends after one repaint by construction.
 */
export function textureReady(req: TextureRequest): boolean {
  const entry = textureCache.peek(`${req.kind}|${req.seed}|${req.size}|${req.color ?? ''}`);
  return entry !== undefined && readyTextures.has(entry);
}

/** Sprite-set analogue of {@link textureReady}. */
export function treeSpritesReady(req: SpriteRequest): boolean {
  const entry = spriteCache.peek(`${req.set}|${req.seed}|${req.size}|${req.count}`);
  return entry !== undefined && readySprites.has(entry);
}

/** Sprite-set analogue of {@link peekTexture}: any ready resolution, closest first. */
export function peekTreeSprites(req: SpriteRequest): TreeSprite[] | null {
  const prefix = `${req.set}|${req.seed}|`;
  const suffix = `|${req.count}`;
  let best: TreeSprite[] | null = null;
  let bestDist = Infinity;
  for (const [key, value] of spriteCache.entries()) {
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    const ready = readySprites.get(value);
    if (!ready) continue;
    const size = Number(key.slice(prefix.length, key.length - suffix.length));
    const dist = Math.abs(Math.log2(size) - Math.log2(req.size));
    if (dist < bestDist) {
      bestDist = dist;
      best = ready;
    }
  }
  return best;
}

export function getTreeSprites(req: SpriteRequest): Promise<TreeSprite[]> {
  const key = `${req.set}|${req.seed}|${req.size}|${req.count}`;
  let entry = spriteCache.get(key);
  if (!entry) {
    entry = provider.generateTreeSprites(req).catch((err: unknown) => {
      spriteCache.delete(key);
      throw err;
    });
    const promise = entry;
    void promise.then((sprites) => readySprites.set(promise, sprites), () => undefined);
    spriteCache.set(key, entry, req.size * req.size * 4 * 2 * req.count);
  }
  return entry;
}

/**
 * A texture tile always covers {@link TEXTURE_TILE_PT} × `fill.scale` page
 * points, whatever pixel size the provider hands back. Decoupling apparent size
 * from tile resolution means a preset looks the same at 96 dpi and at 200 dpi —
 * only the crispness changes.
 */
export const TEXTURE_TILE_PT = 512;

/**
 * Power-of-two tile resolution for a texture drawn at `pxPerPt`.
 *
 * Deliberately targets ~1 texel per **device pixel**. Handing the browser a
 * texture it has to minify heavily is not just wasteful — Chrome picks a
 * mip level from the destination surface, so the same pattern resolves
 * differently in a 400 px export tile than in a 1400 px preview, and a tiled
 * render stops matching an untiled one.
 */
export function textureSizeFor(pxPerPt: number, tileScale: number): number {
  const wanted = TEXTURE_TILE_PT * Math.max(0.05, tileScale) * pxPerPt;
  const pow2 = 1 << Math.round(Math.log2(Math.max(1, wanted)));
  return Math.max(64, Math.min(2048, pow2));
}

/* ------------------------------------------------------------------ */
/* Tinting                                                             */
/* ------------------------------------------------------------------ */

/** {@link FillStyle.tintMode} with the default applied. */
export type TintMode = NonNullable<FillStyle['tintMode']>;

/**
 * Unset reads as `'palette'`.
 *
 * The old behaviour (`'hue'`) is a Canvas `'color'` composite, which by
 * definition *preserves the destination's luminance*. Tinting a texture towards
 * white therefore could not lighten it — white has no hue and no saturation, so
 * all a full-strength white tint could do was drain the colour out and leave the
 * original brightness. Presets that wanted a pale ground had to fight it with
 * layer opacity. `'palette'` is the mode that does what the slider says.
 */
export function resolveTintMode(fill: Pick<FillStyle, 'tintMode'>): TintMode {
  return fill.tintMode ?? 'palette';
}

type Rgb = [number, number, number];

function rgbToHsl(r: number, g: number, b: number): Rgb {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return [h, s, l];
}

function hue2rgb(p: number, q: number, tIn: number): number {
  let t = tIn;
  if (t < 0) t += 1;
  if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
  return p;
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue2rgb(p, q, h + 1 / 3), hue2rgb(p, q, h), hue2rgb(p, q, h - 1 / 3)];
}

/**
 * `#rrggbb` -> components in 0..1. Named apart from `color.ts#parseHex`, which
 * is the same file tree but returns an `{r,g,b}` object in 0..255 -- the two
 * used to share a name and a directory, which made every call site ambiguous.
 */
function parseHexUnit(hex: string): Rgb {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [0.5, 0.5, 0.5];
  let h = m[1] as string;
  if (h.length === 3) h = h[0]! + h[0]! + h[1]! + h[1]! + h[2]! + h[2]!;
  const n = parseInt(h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/**
 * The palette re-tint from `src/assets/raster.ts#retint`, per texel.
 *
 * Keeps each texel's hue/saturation/lightness **offset** from the tile's own
 * base colour and re-expresses it around `to`. Because the offset is preserved
 * in lightness too, a tile tinted towards `#ffffff` becomes a pale version of
 * itself with its contrast intact — which is what `fill.tint` always claimed to
 * do. Duplicated rather than imported because `src/engine` must not depend on
 * `src/assets` (see the module header); the constants are kept in step by hand.
 */
function retint(c: Rgb, from: Rgb, to: Rgb): Rgb {
  const a = rgbToHsl(c[0], c[1], c[2]);
  const f = rgbToHsl(from[0], from[1], from[2]);
  const t = rgbToHsl(to[0], to[1], to[2]);
  const h = t[0] + (a[0] - f[0]) * 0.35; // keep most of the target hue
  const s = clamp01(t[1] + (a[1] - f[1]));
  const l = clamp01(t[2] + (a[2] - f[2]));
  return hslToRgb((h % 1) + (h < 0 ? 1 : 0), s, l);
}

/**
 * A tile's own base colour: the mean of a subsampled grid.
 *
 * Taking it from the pixels rather than from the recipe's declared `base` means
 * imported bitmaps — which have no recipe — re-tint on exactly the same path as
 * the procedural ones.
 */
function meanColor(data: Uint8ClampedArray, width: number, height: number): Rgb {
  const stepX = Math.max(1, Math.floor(width / 64));
  const stepY = Math.max(1, Math.floor(height / 64));
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const i = (y * width + x) * 4;
      r += data[i] as number;
      g += data[i + 1] as number;
      b += data[i + 2] as number;
      n++;
    }
  }
  const inv = 1 / (Math.max(1, n) * 255);
  return [r * inv, g * inv, b * inv];
}

/**
 * Apply `fill.color` to a texture tile at `amount` strength.
 *
 * Both modes are non-destructive to `base` — a new bitmap comes back, and the
 * caller owns it.
 *
 * Cost: `'hue'` is one GPU composite; `'palette'` is an HSL round trip per
 * texel, ~140 ms for a 2048² tile. That is why the caller caches by
 * `(identity, size, colour, amount, mode)` — it is paid once per distinct tint,
 * not once per frame, and a preview tile is a quarter of that.
 */
export async function tintTexture(
  base: ImageBitmap,
  color: string,
  amount: number,
  mode: TintMode,
): Promise<ImageBitmap> {
  const canvas = createCanvas(base.width, base.height);
  const ctx = get2d(canvas, { willReadFrequently: mode === 'palette' });
  ctx.drawImage(base, 0, 0);

  if (mode === 'hue') {
    // Hue/saturation replace: preserves the tile's luminance by construction.
    ctx.globalCompositeOperation = 'color';
    ctx.globalAlpha = Math.min(1, amount);
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, base.width, base.height);
    resetCtx(ctx);
    return await createImageBitmap(canvas);
  }

  const img = ctx.getImageData(0, 0, base.width, base.height);
  const data = img.data;
  const from = meanColor(data, base.width, base.height);
  const to = parseHexUnit(color);
  const k = Math.max(0, Math.min(1, amount));
  const texel: Rgb = [0, 0, 0];

  for (let i = 0; i < data.length; i += 4) {
    const r = (data[i] as number) / 255;
    const g = (data[i + 1] as number) / 255;
    const b = (data[i + 2] as number) / 255;
    texel[0] = r;
    texel[1] = g;
    texel[2] = b;
    const [tr, tg, tb] = retint(texel, from, to);
    data[i] = (r + (tr - r) * k) * 255;
    data[i + 1] = (g + (tg - g) * k) * 255;
    data[i + 2] = (b + (tb - b) * k) * 255;
  }
  ctx.putImageData(img, 0, 0);
  return await createImageBitmap(canvas);
}
