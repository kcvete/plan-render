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

import type { AssetProvider, SpriteRequest, TextureRequest, TreeSprite } from '../types';
import { generateTextureFallback, generateTreeSpritesFallback } from './fallbackAssets';

const fallbackProvider: AssetProvider = {
  generateTexture: generateTextureFallback,
  generateTreeSprites: generateTreeSpritesFallback,
};

let provider: AssetProvider = fallbackProvider;

const textureCache = new Map<string, Promise<ImageBitmap>>();
const spriteCache = new Map<string, Promise<TreeSprite[]>>();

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

export function getTexture(req: TextureRequest): Promise<ImageBitmap> {
  const key = `${req.kind}|${req.seed}|${req.size}|${req.color ?? ''}`;
  let entry = textureCache.get(key);
  if (!entry) {
    entry = provider.generateTexture(req).catch((err: unknown) => {
      textureCache.delete(key);
      throw err;
    });
    textureCache.set(key, entry);
  }
  return entry;
}

export function getTreeSprites(req: SpriteRequest): Promise<TreeSprite[]> {
  const key = `${req.set}|${req.seed}|${req.size}|${req.count}`;
  let entry = spriteCache.get(key);
  if (!entry) {
    entry = provider.generateTreeSprites(req).catch((err: unknown) => {
      spriteCache.delete(key);
      throw err;
    });
    spriteCache.set(key, entry);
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
