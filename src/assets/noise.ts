/**
 * Tileable noise.
 *
 * Every function here takes **tile-space** coordinates `(u, v)` in `[0, 1)` and
 * an integer lattice `period`. Lattice cells are looked up modulo the period,
 * so the field is exactly periodic over the unit square: sampling `u + 1` gives
 * the identical value. That is what makes the generated textures seamless — the
 * noise wraps on a torus rather than being blurred or mirrored at the edges.
 *
 * Because octave periods double (`period * 2^i`), fBm stays tileable as long as
 * the base period is an integer. Domain warping also stays tileable: the warp
 * offsets are themselves periodic, and the lookup wraps anyway.
 *
 * No dependencies — this is hand-written on purpose (see the brief).
 */
import { hash2i, hash3i, toUnit } from './rng.ts';

/** Positive modulo (JS `%` keeps the sign of the dividend). */
function imod(a: number, n: number): number {
  const r = a % n;
  return r < 0 ? r + n : r;
}

/** Quintic fade `6t^5 - 15t^4 + 10t^3` (Perlin's improved interpolant). */
function fade(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Tileable value noise. Returns `[0, 1]`.
 *
 * Cheaper than Perlin and blobbier — good for cloudy mottle and grain.
 */
export function valueNoise2(
  u: number,
  v: number,
  periodX: number,
  periodY: number,
  seed: number,
): number {
  const fx = u * periodX;
  const fy = v * periodY;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fade(fx - x0);
  const ty = fade(fy - y0);
  const xa = imod(x0, periodX);
  const xb = imod(x0 + 1, periodX);
  const ya = imod(y0, periodY);
  const yb = imod(y0 + 1, periodY);

  const v00 = toUnit(hash2i(xa, ya, seed));
  const v10 = toUnit(hash2i(xb, ya, seed));
  const v01 = toUnit(hash2i(xa, yb, seed));
  const v11 = toUnit(hash2i(xb, yb, seed));

  return lerp(lerp(v00, v10, tx), lerp(v01, v11, tx), ty);
}

/**
 * 256 precomputed unit gradients. Perlin needs one per lattice corner, and
 * deriving them with `Math.cos`/`Math.sin` costs eight trig calls per sample —
 * by far the hottest thing in texture generation. A table is ~4x faster and
 * visually indistinguishable at this quantisation.
 */
const GRAD_X = new Float32Array(256);
const GRAD_Y = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const a = (i / 256) * Math.PI * 2;
  GRAD_X[i] = Math.cos(a);
  GRAD_Y[i] = Math.sin(a);
}

/**
 * Tileable Perlin (gradient) noise. Returns roughly `[-1, 1]`.
 *
 * Gradients are unit vectors drawn from the lattice hash, so the field has zero
 * mean and no axis-aligned blockiness.
 */
export function perlin2(
  u: number,
  v: number,
  periodX: number,
  periodY: number,
  seed: number,
): number {
  const fx = u * periodX;
  const fy = v * periodY;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const dx = fx - x0;
  const dy = fy - y0;
  const tx = fade(dx);
  const ty = fade(dy);

  const xa = imod(x0, periodX);
  const xb = imod(x0 + 1, periodX);
  const ya = imod(y0, periodY);
  const yb = imod(y0 + 1, periodY);

  const g = (gx: number, gy: number, ox: number, oy: number): number => {
    const i = hash2i(gx, gy, seed) & 255;
    return (GRAD_X[i] as number) * (dx - ox) + (GRAD_Y[i] as number) * (dy - oy);
  };

  const n00 = g(xa, ya, 0, 0);
  const n10 = g(xb, ya, 1, 0);
  const n01 = g(xa, yb, 0, 1);
  const n11 = g(xb, yb, 1, 1);

  // *1.4142 normalises the theoretical 2D Perlin range to about [-1, 1].
  return lerp(lerp(n00, n10, tx), lerp(n01, n11, tx), ty) * 1.4142;
}

export interface FbmOptions {
  /** Base lattice period along x (integer). */
  periodX: number;
  /** Base lattice period along y (integer, defaults to `periodX`). */
  periodY?: number;
  octaves?: number;
  /** Amplitude falloff per octave. */
  gain?: number;
  /** Frequency multiplier per octave (must be an integer to stay tileable). */
  lacunarity?: number;
  seed: number;
  /** `'perlin'` (signed, default) or `'value'` (unsigned, blobbier). */
  basis?: 'perlin' | 'value';
  /** Fold each octave with `1 - |n|` for crisp ridges / veins. */
  ridged?: boolean;
}

/**
 * Fractional Brownian motion over the tileable basis.
 *
 * Returns roughly `[-1, 1]` for `perlin`, `[0, 1]` for `value` and `ridged`.
 */
export function fbm2(u: number, v: number, opts: FbmOptions): number {
  const {
    periodX,
    periodY = opts.periodX,
    octaves = 4,
    gain = 0.5,
    lacunarity = 2,
    seed,
    basis = 'perlin',
    ridged = false,
  } = opts;

  let sum = 0;
  let amp = 1;
  let norm = 0;
  let px = periodX;
  let py = periodY;

  for (let i = 0; i < octaves; i++) {
    let n =
      basis === 'value'
        ? valueNoise2(u, v, px, py, seed + i * 1013)
        : perlin2(u, v, px, py, seed + i * 1013);
    if (ridged) n = 1 - Math.abs(n);
    sum += n * amp;
    norm += amp;
    amp *= gain;
    px = Math.max(1, Math.round(px * lacunarity));
    py = Math.max(1, Math.round(py * lacunarity));
  }

  return norm > 0 ? sum / norm : 0;
}

/**
 * Tileable Worley / cellular noise.
 *
 * Feature points sit on a jittered `period × period` grid and neighbour lookups
 * wrap, so the cell pattern is continuous across the tile seam. Distances are
 * returned in cell units (`f1`, `f2` are typically < 1.5).
 */
export interface WorleyResult {
  /** Distance to the nearest feature point, in cell units. */
  f1: number;
  /** Distance to the second nearest. `f2 - f1` gives crisp cell borders. */
  f2: number;
  /** Stable id of the owning cell — use it to give each pebble its own colour. */
  id: number;
}

export function worley2(
  u: number,
  v: number,
  period: number,
  seed: number,
  jitter = 1,
): WorleyResult {
  const fx = u * period;
  const fy = v * period;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);

  let f1 = Infinity;
  let f2 = Infinity;
  let id = 0;

  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const cx = x0 + ox;
      const cy = y0 + oy;
      const wx = imod(cx, period);
      const wy = imod(cy, period);
      const h = hash2i(wx, wy, seed);
      const jx = toUnit(h);
      const jy = toUnit(hash3i(wx, wy, 7, seed));
      const px = cx + 0.5 + (jx - 0.5) * jitter;
      const py = cy + 0.5 + (jy - 0.5) * jitter;
      const dx = px - fx;
      const dy = py - fy;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < f1) {
        f2 = f1;
        f1 = d;
        id = h;
      } else if (d < f2) {
        f2 = d;
      }
    }
  }

  return { f1, f2, id };
}

/**
 * Domain-warped fBm: `fbm(p + strength * warp(p))`.
 *
 * The warp field is periodic too, so the result still tiles. This is what turns
 * plain fBm into the cloudy, weathered mottle the reference ground texture has.
 */
export function warpedFbm2(
  u: number,
  v: number,
  opts: FbmOptions & { warpPeriod?: number; warpStrength?: number },
): number {
  const strength = opts.warpStrength ?? 0.15;
  const wp = opts.warpPeriod ?? Math.max(2, Math.round(opts.periodX / 2));
  const wx = fbm2(u, v, { periodX: wp, octaves: 3, seed: opts.seed ^ 0x5bf03635 });
  const wy = fbm2(u, v, { periodX: wp, octaves: 3, seed: opts.seed ^ 0x1a3f7c11 });
  return fbm2(u + wx * strength, v + wy * strength, opts);
}

/**
 * Domain-warped Worley.
 *
 * A raw Worley grid reads as a regular honeycomb — fine for a crackle pattern,
 * wrong for pebbles or foliage. Warping the lookup with a periodic fBm breaks
 * the grid up while keeping the whole field tileable.
 */
export function warpedWorley2(
  u: number,
  v: number,
  opts: { period: number; seed: number; warpPeriod?: number; warpStrength?: number; jitter?: number },
): WorleyResult {
  const strength = opts.warpStrength ?? 0.06;
  const wp = opts.warpPeriod ?? 4;
  const wx = fbm2(u, v, { periodX: wp, octaves: 3, seed: opts.seed ^ 0x2c9277b5 });
  const wy = fbm2(u, v, { periodX: wp, octaves: 3, seed: opts.seed ^ 0x6b43a9f1 });
  return worley2(u + wx * strength, v + wy * strength, opts.period, opts.seed, opts.jitter ?? 1);
}

/** Per-pixel white noise in `[0, 1)` — pixel-space, so grain size is resolution independent. */
export function whiteNoise(x: number, y: number, seed: number): number {
  return toUnit(hash2i(x, y, seed));
}

/** `smoothstep`, clamped. */
export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Clamp to `[lo, hi]`. */
export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Linear interpolation. */
export { lerp };
