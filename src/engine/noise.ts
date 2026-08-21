/**
 * Seamless value noise.
 *
 * Used by the engine's fallback textures and by the `grain` effect. Every
 * lattice lookup wraps on a fixed integer period, so a tile generated at
 * `period = size / cell` repeats without a visible seam and can be used with
 * `REPEAT` in WebGL or `'repeat'` in a `CanvasPattern`.
 */

import { hashInts } from './rng';

/** Hash a wrapped lattice point to `[0, 1)`. */
function lattice(ix: number, iy: number, period: number, seed: number): number {
  const x = ((ix % period) + period) % period;
  const y = ((iy % period) + period) % period;
  return hashInts(x, y, seed) / 4294967296;
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

/** Bilinear, smoothstep-interpolated value noise. Wraps every `period` units. */
export function valueNoise2D(x: number, y: number, period: number, seed: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = smoothstep(x - x0);
  const fy = smoothstep(y - y0);
  const n00 = lattice(x0, y0, period, seed);
  const n10 = lattice(x0 + 1, y0, period, seed);
  const n01 = lattice(x0, y0 + 1, period, seed);
  const n11 = lattice(x0 + 1, y0 + 1, period, seed);
  const a = n00 + (n10 - n00) * fx;
  const b = n01 + (n11 - n01) * fx;
  return a + (b - a) * fy;
}

export interface FbmOptions {
  octaves?: number;
  gain?: number;
  /** Must be an integer so each octave still wraps on the base period. */
  lacunarity?: number;
}

/**
 * Fractal sum of {@link valueNoise2D}. `x`/`y` are in *lattice cells*, and the
 * base period is `period` cells; each octave doubles both, so the whole stack
 * stays seamless on the same tile.
 */
export function fbm2D(
  x: number,
  y: number,
  period: number,
  seed: number,
  options: FbmOptions = {},
): number {
  const octaves = options.octaves ?? 4;
  const gain = options.gain ?? 0.5;
  const lacunarity = Math.max(2, Math.round(options.lacunarity ?? 2));
  let amp = 1;
  let sum = 0;
  let norm = 0;
  let freq = 1;
  for (let o = 0; o < octaves; o++) {
    sum += amp * valueNoise2D(x * freq, y * freq, period * freq, seed + o * 7919);
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return norm > 0 ? sum / norm : 0;
}

/**
 * A seamless monochrome noise tile as RGBA `ImageData`, ready for a repeat
 * pattern. `cell` is the lattice cell size in px (1 = per-pixel white noise).
 */
export function noiseTile(
  size: number,
  seed: number,
  cell = 1,
  octaves = 1,
): ImageData {
  const data = new Uint8ClampedArray(size * size * 4);
  const period = Math.max(1, Math.round(size / cell));
  const inv = period / size;
  let p = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const n =
        octaves <= 1
          ? valueNoise2D(x * inv, y * inv, period, seed)
          : fbm2D(x * inv, y * inv, period, seed, { octaves });
      const v = Math.round(n * 255);
      data[p] = v;
      data[p + 1] = v;
      data[p + 2] = v;
      data[p + 3] = 255;
      p += 4;
    }
  }
  return new ImageData(data, size, size);
}
