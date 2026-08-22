/**
 * Colour maths and scalar-field helpers shared by the texture and sprite
 * generators, plus the thin bridge from a raw RGBA buffer to a browser
 * `ImageBitmap` / canvas.
 *
 * Everything above the bridge is plain typed-array code with no DOM
 * dependency, so the same generators run in the browser, in a worker and under
 * Node (`scripts/preview-assets.ts` uses exactly that).
 */
import { clamp, lerp } from './noise.ts';
import { hash2i, toUnit } from './rng.ts';

/* ------------------------------------------------------------------ */
/* Raw image container                                                 */
/* ------------------------------------------------------------------ */

/** A DOM-free RGBA8 image. `data.length === width * height * 4`. */
export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray<ArrayBuffer>;
}

export function createImage(width: number, height: number): RgbaImage {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

/* ------------------------------------------------------------------ */
/* Colour                                                              */
/* ------------------------------------------------------------------ */

/** Linear RGB triple, components in `[0, 1]`-ish (kept unclamped mid-pipeline). */
export type Rgb = [number, number, number];

const HEX_RE = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** `#rrggbb` / `#rgb` → sRGB triple in `[0, 1]`. Throws on malformed input. */
export function hexToRgb(hex: string): Rgb {
  const m = HEX_RE.exec(hex.trim());
  if (!m) throw new Error(`assets: bad colour "${hex}" (expected #rrggbb)`);
  let h = m[1] as string;
  if (h.length === 3) h = h[0]! + h[0]! + h[1]! + h[1]! + h[2]! + h[2]!;
  const n = parseInt(h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** sRGB triple in `[0, 1]` → `#rrggbb`. */
export function rgbToHex(c: Rgb): string {
  const b = (x: number): string =>
    Math.round(clamp(x, 0, 1) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${b(c[0])}${b(c[1])}${b(c[2])}`;
}

export function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

/**
 * Three-stop ramp `dark → base → light` driven by `t ∈ [0, 1]`, with `0.5`
 * landing exactly on `base`. Every texture funnels its scalar tone field
 * through this, which is what makes the `color` override work uniformly.
 */
export function ramp3(dark: Rgb, base: Rgb, light: Rgb, t: number): Rgb {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? mixRgb(dark, base, x * 2) : mixRgb(base, light, (x - 0.5) * 2);
}

/* --- HSL, used only to re-tint a palette around a new base colour --- */

export function rgbToHsl(c: Rgb): Rgb {
  const [r, g, b] = c;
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

export function hslToRgb(c: Rgb): Rgb {
  const [h, s, l] = c;
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue2rgb(p, q, h + 1 / 3), hue2rgb(p, q, h), hue2rgb(p, q, h - 1 / 3)];
}

/**
 * Re-tint `c` so that it keeps its lightness/saturation *offset* from
 * `fromBase` but is expressed relative to `toBase`. Used to honour
 * `TextureRequest.color` without flattening a palette's internal contrast.
 */
export function retint(c: Rgb, fromBase: Rgb, toBase: Rgb): Rgb {
  const a = rgbToHsl(c);
  const f = rgbToHsl(fromBase);
  const t = rgbToHsl(toBase);
  const h = t[0] + (a[0] - f[0]) * 0.35; // keep most of the target hue
  const s = clamp(t[1] + (a[1] - f[1]), 0, 1);
  const l = clamp(t[2] + (a[2] - f[2]), 0, 1);
  return hslToRgb([(h % 1) + (h < 0 ? 1 : 0), s, l]);
}

/* ------------------------------------------------------------------ */
/* Scalar fields                                                       */
/* ------------------------------------------------------------------ */

/** Allocate a `size × size` scalar field. */
export function field(size: number): Float32Array {
  return new Float32Array(size * size);
}

/** In-place normalise a field to `[0, 1]` (no-op when it is already flat). */
export function normalizeField(f: Float32Array): void {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < f.length; i++) {
    const x = f[i] as number;
    if (x < lo) lo = x;
    if (x > hi) hi = x;
  }
  const d = hi - lo;
  if (!(d > 1e-6)) return;
  for (let i = 0; i < f.length; i++) f[i] = ((f[i] as number) - lo) / d;
}

/**
 * Separable box blur, 3 passes ≈ Gaussian.
 *
 * `wrap` decides whether samples outside the edge come from the opposite side
 * (textures — keeps them seamless) or are clamped (sprites — keeps the shadow
 * from bleeding around the sprite).
 */
export function blurField(
  src: Float32Array,
  width: number,
  height: number,
  radius: number,
  wrap: boolean,
  passes = 3,
): Float32Array {
  const r = Math.max(0, Math.round(radius));
  if (r === 0) return src;
  const scratch = new Float32Array(src.length);
  for (let p = 0; p < passes; p++) {
    boxPass(src, scratch, width, height, r, wrap, false);
    boxPass(scratch, src, width, height, r, wrap, true);
  }
  return src; // blurred in place; the caller owns `src`
}

function boxPass(
  src: Float32Array,
  dst: Float32Array,
  width: number,
  height: number,
  r: number,
  wrap: boolean,
  vertical: boolean,
): void {
  const n = vertical ? height : width;
  const m = vertical ? width : height;
  const strideIn = vertical ? width : 1;
  const strideOut = vertical ? 1 : width;
  const inv = 1 / (2 * r + 1);

  for (let j = 0; j < m; j++) {
    const base = j * strideOut;
    let sum = 0;
    for (let k = -r; k <= r; k++) sum += src[base + sampleIdx(k, n, wrap) * strideIn] as number;
    for (let i = 0; i < n; i++) {
      dst[base + i * strideIn] = sum * inv;
      const out = src[base + sampleIdx(i - r, n, wrap) * strideIn] as number;
      const add = src[base + sampleIdx(i + r + 1, n, wrap) * strideIn] as number;
      sum += add - out;
    }
  }
}

function sampleIdx(i: number, n: number, wrap: boolean): number {
  if (wrap) {
    const m = i % n;
    return m < 0 ? m + n : m;
  }
  return i < 0 ? 0 : i >= n ? n - 1 : i;
}

/**
 * Stamp a soft, wrapping line into a field — the "scratches" / "fibres" pass.
 *
 * Coordinates wrap modulo `size`, so a scratch that runs off the right edge
 * continues at the left and the tile still matches itself.
 */
export function stampLine(
  f: Float32Array,
  size: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radius: number,
  amount: number,
): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  const steps = Math.max(1, Math.ceil(len));
  const rr = Math.max(0.5, radius);
  const ri = Math.ceil(rr);

  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const px = x0 + dx * t;
    const py = y0 + dy * t;
    // Taper the ends so a scratch fades in and out instead of stopping dead.
    const taper = Math.sin(Math.PI * t) ** 0.5;
    const cx = Math.round(px);
    const cy = Math.round(py);
    for (let oy = -ri; oy <= ri; oy++) {
      for (let ox = -ri; ox <= ri; ox++) {
        const d = Math.hypot(cx + ox - px, cy + oy - py);
        if (d > rr) continue;
        const w = (1 - d / rr) ** 2 * taper;
        const ix = ((cx + ox) % size + size) % size;
        const iy = ((cy + oy) % size + size) % size;
        const idx = iy * size + ix;
        f[idx] = (f[idx] as number) + amount * w;
      }
    }
  }
}

/** Pixel-space monochrome grain, deterministic in `(x, y, seed)`. */
export function grainAt(x: number, y: number, seed: number): number {
  return toUnit(hash2i(x, y, seed)) - 0.5;
}

/** Bilinear sample of a wrapping field, in field pixels. */
export function sampleWrapped(f: Float32Array, size: number, x: number, y: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const tx = x - x0;
  const ty = y - y0;
  const xa = ((x0 % size) + size) % size;
  const ya = ((y0 % size) + size) % size;
  const xb = (xa + 1) % size;
  const yb = (ya + 1) % size;
  const v00 = f[ya * size + xa] as number;
  const v10 = f[ya * size + xb] as number;
  const v01 = f[yb * size + xa] as number;
  const v11 = f[yb * size + xb] as number;
  return lerp(lerp(v00, v10, tx), lerp(v01, v11, tx), ty);
}

/* ------------------------------------------------------------------ */
/* DOM bridge                                                          */
/* ------------------------------------------------------------------ */

/** `true` when a canvas/ImageBitmap pipeline is available (browser or worker). */
export function hasCanvas(): boolean {
  return typeof createImageBitmap === 'function' && typeof ImageData === 'function';
}

/** RGBA buffer → `ImageBitmap`. Browser/worker only. */
export async function toImageBitmap(img: RgbaImage): Promise<ImageBitmap> {
  if (!hasCanvas()) {
    throw new Error(
      'assets: ImageBitmap is unavailable in this environment — use the *Data() ' +
        'variants (generateTextureData / generateTreeSpriteData) instead.',
    );
  }
  return createImageBitmap(new ImageData(img.data, img.width, img.height));
}

/** RGBA buffer → canvas. Prefers `OffscreenCanvas`, falls back to a DOM canvas. */
export function toCanvas(img: RgbaImage): HTMLCanvasElement | OffscreenCanvas {
  const canvas: HTMLCanvasElement | OffscreenCanvas =
    typeof OffscreenCanvas === 'function'
      ? new OffscreenCanvas(img.width, img.height)
      : Object.assign(document.createElement('canvas'), {
          width: img.width,
          height: img.height,
        });
  const ctx = canvas.getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (!ctx) throw new Error('assets: could not acquire a 2D context');
  ctx.putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
  return canvas;
}

/**
 * RGBA buffer → `data:image/png` URL, synchronously.
 *
 * Deliberately does **not** go through {@link toCanvas}: that prefers an
 * `OffscreenCanvas`, which has no `toDataURL` (only the async `convertToBlob`).
 * Callers that need a URL to drop into `background-image` right now — the
 * texture dropdowns — need a DOM canvas. Returns `null` outside a document.
 */
export function toDataUrl(img: RgbaImage, type = 'image/png'): string | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
  return canvas.toDataURL(type);
}

/**
 * Nearest-ish box downscale to a square thumbnail. Pure typed-array code so it
 * works without a canvas; averages source pixels so the result is not aliased.
 */
export function downscale(img: RgbaImage, size: number): RgbaImage {
  const out = createImage(size, size);
  const sx = img.width / size;
  const sy = img.height / size;
  for (let y = 0; y < size; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < size; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let j = y0; j < y1; j++) {
        for (let i = x0; i < x1; i++) {
          const k = (j * img.width + i) * 4;
          const av = img.data[k + 3] as number;
          r += (img.data[k] as number) * av;
          g += (img.data[k + 1] as number) * av;
          b += (img.data[k + 2] as number) * av;
          a += av;
          n++;
        }
      }
      const k = (y * size + x) * 4;
      if (a > 0) {
        out.data[k] = r / a;
        out.data[k + 1] = g / a;
        out.data[k + 2] = b / a;
      }
      out.data[k + 3] = n > 0 ? a / n : 0;
    }
  }
  return out;
}
