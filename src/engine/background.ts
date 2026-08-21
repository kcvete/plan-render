/**
 * The page background, plus the two global overlays that ride on top of the
 * finished composite.
 *
 * Everything is painted in **page-point space** so it is anchored to the page
 * rather than to the tile: a vignette computed per tile would band, and a
 * device-space grain pattern would restart at every tile boundary. The one
 * device-space step is the initial wash, which covers whatever lies outside the
 * page rectangle when the viewport is larger than the page.
 *
 * `background.vignette` and `background.grain` are documented in `types.ts` as
 * applying to *the whole render*, so {@link paintGlobalOverlay} runs after the
 * layers, not with the paper.
 */

import type { BackgroundStyle, PageSize } from '../types';
import type { Ctx2D } from './canvas';
import { rgba } from './color';
import { noisePattern } from './grain';

export interface BackgroundPaint {
  /** Texture tile, when `background.mode === 'texture'`. */
  texture: ImageBitmap | null;
  /** Page pt covered by one texture tile edge. */
  tilePt: number;
}

/**
 * @param ctx     already in page-pt space (the tile transform applied)
 * @param canvasW device width of the tile canvas, for the outside-page wash
 */
export function paintBackground(
  ctx: Ctx2D,
  background: BackgroundStyle,
  page: PageSize,
  paint: BackgroundPaint,
  canvasW: number,
  canvasH: number,
): void {
  const opacity = Math.max(0, Math.min(1, background.opacity));

  // Wash — in device space, so it always covers the whole tile.
  const saved = ctx.getTransform();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvasW, canvasH);
  ctx.setTransform(saved);

  const w = page.width;
  const h = page.height;

  ctx.globalAlpha = opacity;
  if (background.mode === 'texture' && paint.texture) {
    const pattern = ctx.createPattern(paint.texture, 'repeat');
    if (pattern) {
      const k = paint.tilePt / paint.texture.width;
      pattern.setTransform(new DOMMatrix().rotate(background.rotation).scale(k));
      ctx.fillStyle = pattern;
      ctx.fillRect(0, 0, w, h);
      // The style colour tints the paper the way `fill.tint` tints a layer:
      // `color` keeps the texture's luminance and takes the hue/saturation.
      ctx.globalCompositeOperation = 'color';
      ctx.fillStyle = background.color;
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'source-over';
    }
  } else {
    ctx.fillStyle = background.color;
    ctx.fillRect(0, 0, w, h);
  }
  ctx.globalAlpha = 1;
}

/**
 * Grain and vignette, over the finished composite. `ctx` is in page-pt space;
 * `pxPerPt` lets the grain be sized in device pixels.
 */
export function paintGlobalOverlay(
  ctx: Ctx2D,
  background: BackgroundStyle,
  page: PageSize,
  pxPerPt: number,
): void {
  const w = page.width;
  const h = page.height;

  if (background.grain > 0) {
    // One noise texel per *device* pixel — film grain, not a blurred smear —
    // but anchored to the page origin, so every render tile samples the same
    // phase and a tiled export matches an untiled one.
    const pattern = noisePattern(ctx, 1, background.seed);
    if (pattern) {
      pattern.setTransform(new DOMMatrix().scale(1 / Math.max(0.01, pxPerPt)));
      ctx.globalCompositeOperation = 'overlay';
      ctx.globalAlpha = Math.min(1, background.grain);
      ctx.fillStyle = pattern;
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
    }
  }

  if (background.vignette > 0) {
    const cx = w / 2;
    const cy = h / 2;
    const inner = Math.min(w, h) * 0.35;
    const outer = Math.hypot(w, h) * 0.62;
    const gradient = ctx.createRadialGradient(cx, cy, inner, cx, cy, outer);
    gradient.addColorStop(0, 'rgba(0,0,0,0)');
    gradient.addColorStop(1, rgba('#000000', Math.min(1, background.vignette)));
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, w, h);
  }
}
