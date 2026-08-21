/**
 * Per-layer effects: edge feather, inner shadow, drop shadow, grain.
 *
 * All four operate on the *composited layer buffer*, which is why the renderer
 * gives every styled layer its own canvas. They are expressed as mask algebra
 * over that buffer:
 *
 *  * **feather** — blur the silhouette, then `destination-in` it, so the layer's
 *    alpha softens at the edge while its colour is untouched (blurring the RGB
 *    would smear a texture; the contract asks for an alpha feather).
 *  * **inner shadow** — blur the *inverted*, offset silhouette and clip it back
 *    to the shape with `destination-in`, then lay it over with `source-atop`.
 *  * **drop shadow** — blur the offset silhouette, tint it, and put it *under*
 *    the layer in a fresh buffer.
 *  * **grain** — a seamless noise tile in `overlay`, re-clipped to the original
 *    silhouette so it never leaks outside the layer.
 *
 * Blurs go through {@link BlurBackend} (WebGL2 when available). Every scratch
 * canvas comes from the shared pool: at 8192² a per-layer allocation would be
 * 256 MB a piece.
 */

import type { EffectStyle, ShadowStyle } from '../types';
import { type AnyCanvas, type Ctx2D, CanvasPool, get2d, resetCtx } from './canvas';
import { type BlurBackend, MIN_SIGMA } from './blur';
import { rgba } from './color';
import { noisePattern } from './grain';

export interface EffectContext {
  blur: BlurBackend;
  pool: CanvasPool;
  /** Output px per page pt. */
  scale: number;
  /** Device offset of this buffer's origin within the full output — the grain
   *  pattern is anchored to it so tiles do not each restart the noise. */
  originX: number;
  originY: number;
  /** Interactive pan/zoom: drop feather, inner shadow and grain. */
  preview: boolean;
}

/** True when the layer needs its own buffer rather than drawing straight through. */
export function hasEffects(effects: EffectStyle, preview: boolean): boolean {
  if (effects.dropShadow.enabled && effects.dropShadow.opacity > 0) return true;
  if (preview) return false;
  if (effects.feather > 0) return true;
  if (effects.innerShadow.enabled && effects.innerShadow.opacity > 0) return true;
  if (effects.grain > 0) return true;
  return false;
}

/** Page-pt margin an effect reaches outside the layer's own geometry. */
export function effectPaddingPt(effects: EffectStyle): number {
  let pad = effects.feather * 3;
  pad = Math.max(pad, shadowReachPt(effects.dropShadow));
  pad = Math.max(pad, shadowReachPt(effects.innerShadow));
  return pad;
}

export function shadowReachPt(shadow: ShadowStyle): number {
  if (!shadow.enabled || shadow.opacity <= 0) return 0;
  return shadow.blur * 3 + Math.max(Math.abs(shadow.offsetX), Math.abs(shadow.offsetY));
}

/**
 * Apply `effects` to `layer`.
 *
 * Returns the canvas to composite. When a drop shadow is present that is a
 * *different* canvas (the shadow has to sit underneath), and the caller is
 * responsible for releasing the original back to the pool.
 */
export function applyEffects(
  layer: AnyCanvas,
  effects: EffectStyle,
  ctx: EffectContext,
  seed: number,
): AnyCanvas {
  const w = layer.width;
  const h = layer.height;
  const { pool, blur, scale, preview } = ctx;

  if (!preview && effects.feather > 0) {
    const sigma = effects.feather * scale;
    if (sigma >= MIN_SIGMA) {
      const mask = silhouette(pool, layer, w, h);
      const blurred = pool.acquire(w, h);
      blur.blurInto(get2d(blurred), mask, w, h, sigma);
      const lctx = get2d(layer);
      resetCtx(lctx);
      lctx.globalCompositeOperation = 'destination-in';
      lctx.drawImage(blurred, 0, 0);
      resetCtx(lctx);
      pool.release(mask);
      pool.release(blurred);
    }
  }

  if (!preview && effects.innerShadow.enabled && effects.innerShadow.opacity > 0) {
    applyInnerShadow(layer, effects.innerShadow, ctx, w, h);
  }

  if (!preview && effects.grain > 0) {
    applyGrain(layer, effects, ctx, seed, w, h);
  }

  if (effects.dropShadow.enabled && effects.dropShadow.opacity > 0) {
    return withDropShadow(layer, effects.dropShadow, ctx, w, h);
  }
  return layer;
}

/** White-on-transparent copy of the layer's alpha. */
function silhouette(pool: CanvasPool, src: AnyCanvas, w: number, h: number): AnyCanvas {
  const out = pool.acquire(w, h);
  const ctx = get2d(out);
  resetCtx(ctx);
  ctx.drawImage(src, 0, 0);
  ctx.globalCompositeOperation = 'source-in';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  resetCtx(ctx);
  return out;
}

function applyInnerShadow(
  layer: AnyCanvas,
  shadow: ShadowStyle,
  { pool, blur, scale }: EffectContext,
  w: number,
  h: number,
): void {
  const sigma = Math.max(shadow.blur * scale, MIN_SIGMA);
  const dx = shadow.offsetX * scale;
  const dy = shadow.offsetY * scale;
  const mask = silhouette(pool, layer, w, h);

  // Everything *outside* the offset shape, in the shadow colour.
  const inverted = pool.acquire(w, h);
  const ictx = get2d(inverted);
  resetCtx(ictx);
  ictx.fillStyle = shadow.color;
  ictx.fillRect(0, 0, w, h);
  ictx.globalCompositeOperation = 'destination-out';
  ictx.drawImage(mask, dx, dy);
  resetCtx(ictx);

  const blurred = pool.acquire(w, h);
  const bctx = get2d(blurred);
  blur.blurInto(bctx, inverted, w, h, sigma);
  resetCtx(bctx);
  bctx.globalCompositeOperation = 'destination-in';
  bctx.drawImage(mask, 0, 0);
  resetCtx(bctx);

  const lctx = get2d(layer);
  resetCtx(lctx);
  lctx.globalAlpha = shadow.opacity;
  lctx.globalCompositeOperation = 'source-atop';
  lctx.drawImage(blurred, 0, 0);
  resetCtx(lctx);

  pool.release(mask);
  pool.release(inverted);
  pool.release(blurred);
}

function applyGrain(
  layer: AnyCanvas,
  effects: EffectStyle,
  { pool, scale, originX, originY }: EffectContext,
  seed: number,
  w: number,
  h: number,
): void {
  const lctx = get2d(layer);
  const mask = silhouette(pool, layer, w, h);
  const cell = Math.max(1, effects.grainScale * scale);
  const pattern = noisePattern(lctx, cell, seed);
  if (pattern) {
    // Device space, but shifted by the tile's own origin so the noise is
    // continuous across tile boundaries.
    pattern.setTransform(new DOMMatrix().translate(-originX, -originY));
    resetCtx(lctx);
    lctx.globalCompositeOperation = 'overlay';
    lctx.globalAlpha = Math.min(1, effects.grain);
    lctx.fillStyle = pattern;
    lctx.fillRect(0, 0, w, h);
    resetCtx(lctx);
    // `overlay` paints over transparent pixels too; clip back to the layer.
    lctx.globalCompositeOperation = 'destination-in';
    lctx.drawImage(mask, 0, 0);
    resetCtx(lctx);
  }
  pool.release(mask);
}

function withDropShadow(
  layer: AnyCanvas,
  shadow: ShadowStyle,
  { pool, blur, scale }: EffectContext,
  w: number,
  h: number,
): AnyCanvas {
  const sigma = Math.max(shadow.blur * scale, MIN_SIGMA);
  const dx = shadow.offsetX * scale;
  const dy = shadow.offsetY * scale;

  const offset = pool.acquire(w, h);
  const octx = get2d(offset);
  resetCtx(octx);
  octx.drawImage(layer, dx, dy);
  octx.globalCompositeOperation = 'source-in';
  octx.fillStyle = '#ffffff';
  octx.fillRect(0, 0, w, h);
  resetCtx(octx);

  const blurred = pool.acquire(w, h);
  const bctx = get2d(blurred);
  blur.blurInto(bctx, offset, w, h, sigma);
  resetCtx(bctx);
  bctx.globalCompositeOperation = 'source-in';
  bctx.fillStyle = shadow.color;
  bctx.fillRect(0, 0, w, h);
  resetCtx(bctx);

  const out = pool.acquire(w, h);
  const octx2 = get2d(out);
  resetCtx(octx2);
  octx2.globalAlpha = Math.min(1, shadow.opacity);
  octx2.drawImage(blurred, 0, 0);
  octx2.globalAlpha = 1;
  octx2.drawImage(layer, 0, 0);
  resetCtx(octx2);

  pool.release(offset);
  pool.release(blurred);
  return out;
}

/** Convenience for callers that want a tinted, blurred blob of an arbitrary mask. */
export function blurredTint(
  pool: CanvasPool,
  blur: BlurBackend,
  src: AnyCanvas,
  w: number,
  h: number,
  sigma: number,
  color: string,
  alpha: number,
): AnyCanvas {
  const out = pool.acquire(w, h);
  const ctx: Ctx2D = get2d(out);
  blur.blurInto(ctx, src, w, h, Math.max(sigma, MIN_SIGMA));
  resetCtx(ctx);
  ctx.globalCompositeOperation = 'source-in';
  ctx.fillStyle = rgba(color, alpha);
  ctx.fillRect(0, 0, w, h);
  resetCtx(ctx);
  return out;
}
