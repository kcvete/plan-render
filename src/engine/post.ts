/**
 * Global grade applied to the finished composite.
 *
 * Done as explicit `ImageData` maths rather than `ctx.filter`, for two reasons:
 * `ctx.filter` is not available everywhere, and — more importantly — the result
 * has to be bit-identical between the preview, a single-canvas export and a
 * tiled export, which rules out anything the browser is free to approximate.
 *
 * The transform is per-pixel and order-dependent: exposure (in stops), then
 * contrast around mid-grey, then saturation around luma, then a warm/cool tilt.
 * A 4096² tile costs ~120 ms, and the whole pass is skipped when the grade is
 * the identity.
 */

import type { PostStyle } from '../types';
import type { Ctx2D } from './canvas';

export function isIdentityPost(post: PostStyle): boolean {
  return (
    post.exposure === 0 && post.contrast === 0 && post.saturation === 0 && post.temperature === 0
  );
}

/** 256-entry lookup for the exposure+contrast part, which is per-channel. */
function toneCurve(exposure: number, contrast: number): Uint8ClampedArray {
  const gain = Math.pow(2, exposure);
  const c = 1 + contrast;
  const lut = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) {
    let v = (i / 255) * gain;
    v = (v - 0.5) * c + 0.5;
    lut[i] = Math.round(Math.max(0, Math.min(1, v)) * 255);
  }
  return lut;
}

export function applyPost(ctx: Ctx2D, post: PostStyle, width: number, height: number): void {
  if (isIdentityPost(post)) return;
  const saved = ctx.getTransform();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const image = ctx.getImageData(0, 0, width, height);
  applyPostToImageData(image, post);
  ctx.putImageData(image, 0, 0);
  ctx.setTransform(saved);
}

export function applyPostToImageData(image: ImageData, post: PostStyle): void {
  const lut = toneCurve(post.exposure, post.contrast);
  const sat = 1 + post.saturation;
  const temp = Math.max(-1, Math.min(1, post.temperature));
  const warm = 1 + temp * 0.14;
  const cool = 1 - temp * 0.14;
  const data = image.data;
  const doSat = post.saturation !== 0;
  const doTemp = temp !== 0;

  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    let r = lut[data[i]];
    let g = lut[data[i + 1]];
    let b = lut[data[i + 2]];

    if (doSat) {
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = luma + (r - luma) * sat;
      g = luma + (g - luma) * sat;
      b = luma + (b - luma) * sat;
    }
    if (doTemp) {
      r *= warm;
      b *= cool;
    }

    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
  }
}
