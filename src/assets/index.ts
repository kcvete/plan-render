/**
 * `src/assets` — procedural, self-contained textures and tree sprites.
 *
 * Nothing here touches the network or ships a binary: every pixel is generated
 * from a seeded hash at runtime, so the same request always yields the same
 * bytes (`CONTRACTS.md` §6).
 *
 * Two layers of API:
 *
 * * **Contract entry points** — `generateTexture()` / `generateTreeSprites()`
 *   return `ImageBitmap`s and need a browser or worker.
 * * **DOM-free cores** — `generateTextureData()` / `generateTreeSpriteData()`
 *   return raw RGBA buffers and run anywhere, including Node. The preview
 *   harness (`scripts/preview-assets.ts`) uses these.
 *
 * ```ts
 * import { getTexture, getTreeSprites } from './assets/index.ts';
 *
 * const ground = await getTexture('sage');              // 1024² seamless tile
 * const trees  = await getTreeSprites('mixed', { count: 16 });
 * ```
 */

export {
  DEFAULT_TEXTURE_SIZE,
  FALLBACK_TEXTURE_ID,
  TEXTURE_IDS,
  TEXTURE_INFO,
  clearTextureCache,
  isBuiltinTexture,
  defaultSeed as defaultTextureSeed,
  generateTexture,
  generateTextureData,
  getTexture,
  getTextureCanvas,
  getTextureData,
  getTextureThumbnail,
  getTextureThumbnailData,
  type TextureInfo,
  type TextureOptions,
} from './textures.ts';

export {
  DEFAULT_SPRITE_COUNT,
  DEFAULT_SPRITE_SIZE,
  FALLBACK_SPRITE_SET_ID,
  SPRITE_SET_IDS,
  SPRITE_SET_INFO,
  clearSpriteCache,
  isBuiltinSpriteSet,
  defaultSpriteSeed,
  generateTreeSprites,
  generateTreeSpriteData,
  getTreeSprites,
  getTreeSpriteData,
  pickSprite,
  type SpriteOptions,
  type SpriteSetInfo,
  type TreeSpriteData,
} from './sprites.ts';

export {
  createImage,
  downscale,
  hasCanvas,
  hexToRgb,
  rgbToHex,
  toCanvas,
  toDataUrl,
  toImageBitmap,
  type Rgb,
  type RgbaImage,
} from './raster.ts';

export {
  CUSTOM_PREFIX,
  MAX_TILE_SIZE,
  SPRITE_STORE_SIZE,
  THUMB_SIZE,
  awaitPendingRestore,
  clearImportedCaches,
  customIdsInProject,
  deleteImportedSpriteSet,
  deleteImportedTexture,
  embedProjectAssets,
  hashOf,
  importSpriteSet,
  importTexture,
  importedLabel,
  importedSpriteSet,
  importedTexture,
  importedThumbUrl,
  importsAreSessionOnly,
  isCustomId,
  listImportedSpriteSets,
  listImportedTextures,
  loadImportedAssets,
  makeTileable,
  onImportedAssetsChanged,
  previewTile,
  resolveImportedSprites,
  resolveImportedTexture,
  resolveImportedTextureData,
  restoreProjectAssets,
  type ImportSpriteSetOptions,
  type ImportTextureOptions,
} from './imported.ts';

export { Rng, mixSeed, seedFromString } from './rng.ts';
export { fbm2, perlin2, valueNoise2, warpedFbm2, worley2 } from './noise.ts';
