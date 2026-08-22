/**
 * `src/engine` public surface.
 *
 * The three exports the contract names — `createRenderer`, `render`,
 * `exportPng` — plus the asset injection point and a few diagnostics the UI and
 * the test harness use.
 */

export { createRenderer, render, sharedRenderer, soloProject, PlanRenderer, DEFAULT_MAX_TILE } from './renderer';
export type { Prepared, TileGeom, LayerPrep, InteractiveRenderOptions, TilePaintFlags } from './renderer';
export { exportPng, exportPngDataUrl, exportPngWith, blobToDataUrl } from './export';
export { setAssetProvider, usingFallbackAssets, clearAssetCache, TEXTURE_TILE_PT } from './assets';
export { generateTextureFallback, generateTreeSpritesFallback } from './fallbackAssets';
export { planSymbols, type SymbolPlan, type SymbolPlacement } from './symbols';
export { planTiles, planBands, type Tile, type TilePlan, type BandPlan } from './tiles';
export {
  computeClosedFlags,
  computeLooseClosedFlags,
  paintLayerItems,
  strokeUsesSourceColor,
  type LayerPaintStats,
} from './layerPaint';
export { createBlurBackend, type BlurBackend } from './blur';
export { supportsStreamingPng, encodePngStreaming } from './png';
export { applyPostToImageData, isIdentityPost } from './post';
export { createCanvas, canvasToBlob, type AnyCanvas } from './canvas';
