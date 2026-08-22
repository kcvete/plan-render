/**
 * Procedural, seamless ground/paper textures.
 *
 * Contract: `CONTRACTS.md` §6 — `generateTexture({kind, seed, size, color?})`
 * resolves to an `ImageBitmap` that tiles exactly (the noise wraps on a torus,
 * see `noise.ts`) and is byte-identical for a given request.
 *
 * Every recipe is split into three passes, which is both an art decision and
 * the reason a 1024² tile takes ~0.3 s instead of ~8 s:
 *
 * * **`coarse`** — the material's identity (cloud scale, ripples, pebbles), in
 *   tile space. Expensive (fBm, Worley), so it is evaluated once on a fixed
 *   `COARSE_RES` grid and bilinearly upsampled. Because these features are
 *   defined as fractions of the tile, upsampling is exactly what "the same
 *   material at a higher resolution" means — nothing is lost.
 * * **`fine`** — pixel-scale detail (grit, fibres, leaf speckle) whose lattice
 *   period is derived from `size`, so it stays the same *physical* size at any
 *   resolution. Cheap value noise, evaluated per output pixel.
 * * **`detail`** — wrapping scratch/fibre stamps drawn straight into the
 *   full-resolution field.
 *
 * The tone field then goes through one shared `dark → base → light` ramp, picks
 * up the accent colour, and gets pixel-space grain. Because colourisation is a
 * single shared step, `TextureRequest.color` can re-tint any texture without
 * flattening its internal contrast (see `retint()`).
 */
import { LruCache } from '../core/lru.ts';
import type {
  BuiltinTextureId,
  GenerateTexture,
  TextureId,
  TextureRequest,
} from '../types.ts';
import {
  awaitPendingRestore,
  isCustomId,
  onImportedAssetsChanged,
  resolveImportedTexture,
} from './imported.ts';
import { clamp, fbm2, smoothstep, valueNoise2, warpedFbm2, warpedWorley2 } from './noise.ts';
import {
  createImage,
  downscale,
  grainAt,
  hexToRgb,
  retint,
  sampleWrapped,
  stampLine,
  toCanvas,
  toImageBitmap,
  type Rgb,
  type RgbaImage,
} from './raster.ts';
import { Rng, seedFromString } from './rng.ts';

/* ------------------------------------------------------------------ */
/* Recipe model                                                        */
/* ------------------------------------------------------------------ */

/**
 * Grid the expensive tile-space passes are evaluated on before upsampling.
 * 384 keeps the mid-frequency mottle crisp in a 1024² tile while costing a
 * seventh of what per-pixel evaluation would.
 */
const COARSE_RES = 384;

interface Recipe {
  label: string;
  description: string;
  dark: string;
  base: string;
  light: string;
  /** Secondary colour blended in through the accent mask. */
  accent?: string;
  /** Peak accent strength, 0..1. */
  accentAmount?: number;
  /** Pixel-space grain amplitude, in 0..255 units. */
  grain: number;
  /** Tile-space structure — evaluated on the `COARSE_RES` grid. */
  coarse(u: number, v: number, seed: number): number;
  /** Optional accent mask, 0..1. Also coarse. */
  accentMask?(u: number, v: number, seed: number): number;
  /** Pixel-scale detail, additive, evaluated at full resolution. */
  fine?(u: number, v: number, size: number, seed: number): number;
  /** Wrapping stamps applied to the full-resolution tone field. */
  detail?(tone: Float32Array, size: number, seed: number): void;
}

/** Detail frequency that stays constant in *pixels*, not in tile fractions. */
function microPeriod(size: number, pxPerFeature: number): number {
  return Math.max(4, Math.min(size >> 1, Math.round(size / pxPerFeature)));
}

/** Evaluate a tile-space function on a `res × res` grid. */
function coarseField(
  res: number,
  seed: number,
  fn: (u: number, v: number, s: number) => number,
): Float32Array {
  const out = new Float32Array(res * res);
  const inv = 1 / res;
  for (let y = 0; y < res; y++) {
    const v = (y + 0.5) * inv;
    const row = y * res;
    for (let x = 0; x < res; x++) out[row + x] = fn((x + 0.5) * inv, v, seed);
  }
  return out;
}

/** Wrapping bilinear upsample of a coarse grid onto a `size × size` field. */
function upsample(src: Float32Array, res: number, size: number): Float32Array {
  if (res === size) return src;
  const out = new Float32Array(size * size);
  const k = res / size;
  for (let y = 0; y < size; y++) {
    const sy = (y + 0.5) * k - 0.5;
    const row = y * size;
    for (let x = 0; x < size; x++) {
      out[row + x] = sampleWrapped(src, res, (x + 0.5) * k - 0.5, sy);
    }
  }
  return out;
}

function clampField(f: Float32Array): Float32Array {
  for (let i = 0; i < f.length; i++) f[i] = clamp(f[i] as number, 0, 1);
  return f;
}

/**
 * Wrapping scratches / fibres. Directional bias `dir` is in radians; `spread`
 * widens the angular distribution (Math.PI = fully random).
 */
function scratches(
  f: Float32Array,
  size: number,
  rng: Rng,
  opts: {
    count: number;
    length: [number, number];
    radius: [number, number];
    amount: [number, number];
    dir?: number;
    spread?: number;
  },
): void {
  const { count, length, radius, amount, dir = 0, spread = Math.PI } = opts;
  for (let i = 0; i < count; i++) {
    const a = dir + (rng.next() - 0.5) * 2 * spread;
    const len = rng.range(length[0], length[1]) * size;
    const x0 = rng.next() * size;
    const y0 = rng.next() * size;
    // Slight arc so scratches do not read as ruler-straight.
    const bend = rng.gauss() * 0.25;
    const mx = x0 + Math.cos(a) * len * 0.5 + Math.cos(a + Math.PI / 2) * len * bend * 0.5;
    const my = y0 + Math.sin(a) * len * 0.5 + Math.sin(a + Math.PI / 2) * len * bend * 0.5;
    const x1 = x0 + Math.cos(a) * len;
    const y1 = y0 + Math.sin(a) * len;
    const r = rng.range(radius[0], radius[1]);
    const amt = rng.range(amount[0], amount[1]);
    stampLine(f, size, x0, y0, mx, my, r, amt);
    stampLine(f, size, mx, my, x1, y1, r, amt);
  }
}

/* ------------------------------------------------------------------ */
/* Recipes                                                             */
/* ------------------------------------------------------------------ */

/**
 * Cloudy mottle, shared by the dark `moody-green` variant.
 *
 * `sage` itself no longer uses this — see {@link sageGroundCoarse}, which is
 * the same idea at roughly 2.5× the tone amplitude. Keeping the mild version
 * here keeps the night background exactly as it was.
 */
function sageCoarse(contrast: number) {
  return (u: number, v: number, seed: number): number => {
    const cloud = warpedFbm2(u, v, {
      periodX: 3,
      octaves: 6,
      gain: 0.56,
      seed,
      warpPeriod: 2,
      warpStrength: 0.24,
    });
    const patch = fbm2(u, v, { periodX: 7, octaves: 3, seed: seed ^ 0x51a2 });
    // A second, tighter mottle is what stops the tile reading as a soft gradient.
    const mottle = fbm2(u, v, { periodX: 21, octaves: 3, gain: 0.5, seed: seed ^ 0x9b04 });
    const veins = fbm2(u, v, {
      periodX: 11,
      octaves: 4,
      gain: 0.6,
      seed: seed ^ 0x2b7d,
      ridged: true,
    });
    return (
      0.5 +
      contrast * (0.34 * cloud + 0.13 * patch + 0.1 * mottle) -
      contrast * 0.26 * Math.pow(clamp(veins, 0, 1), 5)
    );
  };
}

/**
 * The hero ground texture's structure — `samples/ref-final.png` read as a
 * tone field rather than as a colour.
 *
 * The previous recipe was measurably flat: a 512² tile came out at mean
 * luminance 157 with a standard deviation of **5.2**, and once the render's
 * washes had knocked that back the open meadow was a near-uniform 168 ± 13,
 * with the little variation it had coming almost entirely from the layer's
 * per-pixel grain. The reference is nothing like that — its meadow carries
 * broad shaded lobes you can see from across the room, and the ground reads
 * as *ground* because of them.
 *
 * So: **two cloud scales, both domain-warped**, at amplitudes that actually
 * move the ramp.
 *
 *  * `cloudA` (period 3, 6 octaves) is the big weather — the lobes that make
 *    one end of a field darker than the other.
 *  * `cloudB` (period 10, warped separately) is the second scale the brief
 *    asks for: patches a tenth of the tile across. Warping it with its own
 *    field rather than reusing A's keeps the two from lining up into one
 *    lumpy gradient.
 *  * `mottle` (period 26) breaks B's edges so it does not read as a second
 *    gradient, and
 *  * `veins` is the ridged dark seam — raised to the 4th rather than the 5th
 *    power so the seams read as weathering, not as hairlines.
 *
 * The sum has a standard deviation of ~0.19 in tone, against ~0.08 before,
 * and clips a percent or so at each end on purpose: a meadow wants a few
 * patches that bottom out in the shadow colour, and the ramp's `dark` /
 * `light` are chosen to be pleasant places to clip.
 *
 * **Why the weight sits on `cloudB`, not `cloudA`.** The first cut of this
 * put 0.85 on the period-3 lobes, which is where a photographed meadow's
 * energy actually is — and the render came back with a visible chequerboard.
 * A texture tile repeats; the *lowest* frequency in it is the one that repeats
 * legibly, because the eye locks onto a big shape recurring on a lattice long
 * before it notices a small one. At the amplitudes here that put a 15-unit
 * luminance lobe on a 179 pt grid across the whole site. Broad weather in a
 * tiling texture has to come from a bigger tile (`fill.scale`, which the Moody
 * preset now sets to 1.2 for `območje` — a 614 pt tile, four repeats across the
 * site instead of fourteen), not from a bigger amplitude at period 3.
 */
function sageGroundCoarse(u: number, v: number, seed: number): number {
  const cloudA = warpedFbm2(u, v, {
    periodX: 3,
    octaves: 6,
    gain: 0.56,
    seed,
    warpPeriod: 2,
    warpStrength: 0.3,
  });
  const cloudB = warpedFbm2(u, v, {
    periodX: 10,
    octaves: 4,
    gain: 0.5,
    seed: seed ^ 0x51a2,
    warpPeriod: 6,
    warpStrength: 0.15,
  });
  const mottle = fbm2(u, v, { periodX: 26, octaves: 3, gain: 0.5, seed: seed ^ 0x9b04 });
  const veins = fbm2(u, v, {
    periodX: 11,
    octaves: 4,
    gain: 0.6,
    seed: seed ^ 0x2b7d,
    ridged: true,
  });
  return (
    0.6 +
    0.5 * cloudA +
    0.72 * cloudB +
    0.4 * mottle -
    0.34 * Math.pow(clamp(veins, 0, 1), 4)
  );
}

function sageDetail(tone: Float32Array, size: number, seed: number): void {
  const rng = new Rng(seed ^ 0x9a11);
  scratches(tone, size, rng, {
    count: Math.round((size / 256) * 14),
    length: [0.08, 0.45],
    radius: [size / 900, size / 380],
    amount: [-0.1, -0.03],
  });
  scratches(tone, size, rng, {
    count: Math.round((size / 256) * 6),
    length: [0.05, 0.2],
    radius: [size / 700, size / 340],
    amount: [0.03, 0.08],
  });
}

/**
 * Three detail scales, all pixel-referenced so they survive any tile size: a
 * ~13 px dirty mottle, a ~5 px grain, and faint ridged crackle for the dark
 * hairline crazing the reference photo has.
 */
const sageFine = (u: number, v: number, size: number, seed: number): number => {
  const grain = fbm2(u, v, {
    periodX: microPeriod(size, 5),
    octaves: 2,
    seed: seed ^ 0x7f31,
    basis: 'value',
  });
  const mottle = fbm2(u, v, {
    periodX: microPeriod(size, 13),
    octaves: 2,
    gain: 0.55,
    seed: seed ^ 0x3ce8,
    basis: 'value',
  });
  const crackle = fbm2(u, v, {
    periodX: microPeriod(size, 9),
    octaves: 2,
    gain: 0.5,
    seed: seed ^ 0x1d4a,
    ridged: true,
  });
  return 0.1 * (grain - 0.5) + 0.09 * (mottle - 0.5) - 0.07 * Math.pow(clamp(crackle, 0, 1), 4);
};

const sageAccent = (u: number, v: number, seed: number): number =>
  smoothstep(0.12, 0.55, fbm2(u, v, { periodX: 4, octaves: 3, seed: seed ^ 0x3c19 }));

/* ------------------------------------------------------------------ */

const grassCoarse = (u: number, v: number, seed: number): number => {
  const clump = warpedFbm2(u, v, {
    periodX: 5,
    octaves: 4,
    gain: 0.55,
    seed,
    warpPeriod: 3,
    warpStrength: 0.12,
  });
  const tufts = fbm2(u, v, { periodX: 17, octaves: 3, seed: seed ^ 0x60c3 });
  return 0.5 + 0.3 * clump + 0.18 * tufts;
};

/** Anisotropic: fine across x, coarse along y → vertical blade streaks. */
const grassFine = (u: number, v: number, size: number, seed: number): number => {
  const p = microPeriod(size, 3);
  const blades = fbm2(u, v, {
    periodX: p,
    periodY: Math.max(4, p >> 3),
    octaves: 2,
    seed: seed ^ 0x1f77,
    basis: 'value',
  });
  return 0.13 * (blades - 0.5);
};

/* ------------------------------------------------------------------ */

const meadowCoarse = (u: number, v: number, seed: number): number => {
  const cloud = warpedFbm2(u, v, {
    periodX: 4,
    octaves: 5,
    gain: 0.5,
    seed,
    warpPeriod: 2,
    warpStrength: 0.16,
  });
  const mow = Math.sin(
    (u * 6 + v * 2) * Math.PI * 2 + fbm2(u, v, { periodX: 6, octaves: 2, seed }) * 2,
  );
  return 0.5 + 0.22 * cloud + 0.035 * mow;
};

const meadowFine = (u: number, v: number, size: number, seed: number): number =>
  0.09 *
  (fbm2(u, v, { periodX: microPeriod(size, 7), octaves: 2, seed: seed ^ 0x22a7, basis: 'value' }) -
    0.5);

/* ------------------------------------------------------------------ */

const sandCoarse = (u: number, v: number, seed: number): number => {
  const dunes = fbm2(u, v, { periodX: 3, periodY: 5, octaves: 4, gain: 0.55, seed });
  const ripple = Math.sin(
    (u * 8 + v * 3) * Math.PI * 2 + fbm2(u, v, { periodX: 4, octaves: 4, seed: seed ^ 0x91 }) * 5.5,
  );
  return 0.5 + 0.22 * dunes + 0.035 * ripple;
};

const sandFine = (u: number, v: number, size: number, seed: number): number => {
  const p = microPeriod(size, 2.5);
  return 0.2 * (valueNoise2(u, v, p, p, seed ^ 0x5ce1) - 0.5);
};

/* ------------------------------------------------------------------ */

const waterCoarse = (u: number, v: number, seed: number): number => {
  const warp = fbm2(u, v, { periodX: 5, octaves: 3, seed: seed ^ 0x1234 });
  // Integer coefficients keep the sines periodic over the tile. Two crossing
  // wave trains read as a light breeze; parallel ones read as corduroy.
  const r1 = Math.sin((u * 3 + v * 9) * Math.PI * 2 + warp * 3.4);
  const r2 = Math.sin((u * 10 - v * 3) * Math.PI * 2 - warp * 2.6);
  const swell = fbm2(u, v, { periodX: 3, periodY: 6, octaves: 4, gain: 0.5, seed: seed ^ 0x77aa });
  const deep = fbm2(u, v, { periodX: 2, octaves: 3, seed: seed ^ 0x2f5b });
  return 0.5 + 0.02 * r1 + 0.014 * r2 + 0.13 * swell + 0.21 * deep;
};

const waterAccent = (u: number, v: number, seed: number): number =>
  smoothstep(0.05, 0.6, fbm2(u, v, { periodX: 3, octaves: 3, seed: seed ^ 0x6d02 }));

/* ------------------------------------------------------------------ */

const soilCoarse = (u: number, v: number, seed: number): number => {
  const clods = warpedFbm2(u, v, {
    periodX: 6,
    octaves: 5,
    gain: 0.55,
    seed,
    warpPeriod: 3,
    warpStrength: 0.25,
  });
  const { f1, id } = warpedWorley2(u, v, {
    period: 13,
    seed: seed ^ 0x3311,
    warpPeriod: 4,
    warpStrength: 0.1,
  });
  const pebble = smoothstep(0.3, 0.06, f1) * (((id >>> 9) & 255) / 255 - 0.35);
  return 0.5 + 0.3 * clods + 0.3 * pebble;
};

const soilFine = (u: number, v: number, size: number, seed: number): number => {
  const p = microPeriod(size, 2);
  return 0.18 * (valueNoise2(u, v, p, p, seed ^ 0x8f2c) - 0.5);
};

const soilAccent = (u: number, v: number, seed: number): number =>
  smoothstep(0.1, 0.7, fbm2(u, v, { periodX: 5, octaves: 3, seed: seed ^ 0x4a4a }));

/* ------------------------------------------------------------------ */

const gravelCoarse = (u: number, v: number, seed: number): number => {
  // Warped cells: an unwarped Worley grid reads as a honeycomb, not stones.
  const big = warpedWorley2(u, v, { period: 16, seed, warpPeriod: 4, warpStrength: 0.07 });
  const small = warpedWorley2(u, v, {
    period: 24,
    seed: seed ^ 0x9d,
    warpPeriod: 6,
    warpStrength: 0.05,
  });
  const stoneTone = ((big.id >>> 11) & 255) / 255;
  // Sizes near the cell radius let neighbours touch — that reads as "packed".
  const stoneSize = 0.62 + 0.34 * (((big.id >>> 3) & 255) / 255);
  const dome = smoothstep(stoneSize, stoneSize * 0.2, big.f1);
  // Each stone is lighter *or* darker than the bed; a purely additive dome
  // would make every stone a highlight, which reads as popcorn.
  const rim = smoothstep(stoneSize * 0.3, stoneSize, big.f1);
  const chips = smoothstep(0.3, 0.06, small.f1) * (((small.id >>> 7) & 255) / 255 - 0.5);
  return 0.54 + 0.46 * (stoneTone - 0.5) * dome - 0.24 * rim + 0.1 * chips;
};

const gravelFine = (u: number, v: number, size: number, seed: number): number => {
  const p = microPeriod(size, 2);
  return 0.12 * (valueNoise2(u, v, p, p, seed ^ 0x2244) - 0.5);
};

/* ------------------------------------------------------------------ */

const paperCoarse = (u: number, v: number, seed: number): number =>
  0.55 +
  0.16 *
    warpedFbm2(u, v, {
      periodX: 3,
      octaves: 5,
      gain: 0.5,
      seed,
      warpPeriod: 2,
      warpStrength: 0.18,
    });

const paperFine = (u: number, v: number, size: number, seed: number): number =>
  0.1 *
  (fbm2(u, v, { periodX: microPeriod(size, 5), octaves: 2, seed: seed ^ 0x71b3, basis: 'value' }) -
    0.5);

function paperDetail(tone: Float32Array, size: number, seed: number): void {
  const rng = new Rng(seed ^ 0x7a5d);
  // Fibres: many very thin, short strokes, both lighter and darker.
  scratches(tone, size, rng, {
    count: Math.round((size / 256) * 130),
    length: [0.01, 0.05],
    radius: [size / 2000, size / 900],
    amount: [-0.09, 0.09],
  });
  scratches(tone, size, rng, {
    count: Math.round((size / 256) * 8),
    length: [0.1, 0.5],
    radius: [size / 1400, size / 800],
    amount: [-0.05, 0.05],
  });
}

const paperAccent = (u: number, v: number, seed: number): number =>
  smoothstep(0.2, 0.85, fbm2(u, v, { periodX: 2, octaves: 3, seed: seed ^ 0x1abc }));

/* ------------------------------------------------------------------ */

const concreteCoarse = (u: number, v: number, seed: number): number => {
  const blotch = warpedFbm2(u, v, {
    periodX: 4,
    octaves: 5,
    gain: 0.52,
    seed,
    warpPeriod: 2,
    warpStrength: 0.3,
  });
  const mottle = fbm2(u, v, { periodX: 13, octaves: 3, seed: seed ^ 0x5f1c });
  return 0.55 + 0.27 * blotch + 0.12 * mottle;
};

const concreteFine = (u: number, v: number, size: number, seed: number): number => {
  const p = microPeriod(size, 2);
  const n = valueNoise2(u, v, p, p, seed ^ 0x60a1);
  return -smoothstep(0.86, 1, n) * 0.5 + 0.09 * (n - 0.5);
};

function concreteDetail(tone: Float32Array, size: number, seed: number): void {
  const rng = new Rng(seed ^ 0x3d70);
  scratches(tone, size, rng, {
    count: Math.round((size / 256) * 5),
    length: [0.2, 0.7],
    radius: [size / 1600, size / 900],
    amount: [-0.16, -0.07],
  });
  scratches(tone, size, rng, {
    count: Math.round((size / 256) * 18),
    length: [0.02, 0.12],
    radius: [size / 1800, size / 1000],
    amount: [-0.1, -0.03],
  });
}

/* ------------------------------------------------------------------ */

/** Massed foliage — overlapping crowns, for filling wooded areas. */
const canopyCoarse = (u: number, v: number, seed: number): number => {
  // Two warped cell scales stacked = overlapping crowns. No cell-edge term:
  // visible Worley walls are what makes foliage look like reptile skin.
  const crowns = warpedWorley2(u, v, { period: 7, seed, warpPeriod: 3, warpStrength: 0.12 });
  const puffs = warpedWorley2(u, v, {
    period: 15,
    seed: seed ^ 0x3a7,
    warpPeriod: 5,
    warpStrength: 0.07,
  });
  const crownSize = 0.4 + 0.34 * (((crowns.id >>> 13) & 255) / 255);
  const crown = smoothstep(crownSize + 0.22, 0.02, crowns.f1);
  const puff = smoothstep(0.42, 0.02, puffs.f1);
  const crownTone = ((crowns.id >>> 5) & 255) / 255;
  const big = fbm2(u, v, { periodX: 3, octaves: 3, seed: seed ^ 0x11c9 });
  return 0.4 + 0.24 * crown + 0.18 * (crownTone - 0.5) * crown + 0.16 * puff * crown + 0.12 * big;
};

const canopyFine = (u: number, v: number, size: number, seed: number): number =>
  0.24 *
  (fbm2(u, v, {
    periodX: microPeriod(size, 3),
    octaves: 3,
    gain: 0.55,
    seed: seed ^ 0x4e21,
    basis: 'value',
  }) -
    0.5);

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

const RECIPES: Record<BuiltinTextureId, Recipe> = {
  sage: {
    label: 'Sage ground',
    description: 'Mottled sage/olive — the reference ground texture.',
    // A wider *and* lower ramp than STYLE-NOTE's three sample colours
    // (`#7f8c66` / `#9aa882` / `#b8c4a0`, only 56 luminance units end to end).
    // Structure alone cannot produce a mottle the ramp has no room for: at the
    // tone spread `sageGroundCoarse` now delivers, 56 units buy a texture with
    // a standard deviation of ~11, and the render's washes take a quarter of
    // that back. 99 units give a tile at 146 ± 19 and land the finished open
    // meadow at 157 ± 21, which is the figure §6 of CONTRACTS.md now names.
    dark: '#5d6b43',
    base: '#8e9c76',
    light: '#c2cdab',
    accent: '#ada474',
    accentAmount: 0.2,
    grain: 8,
    coarse: sageGroundCoarse,
    fine: sageFine,
    detail: sageDetail,
    accentMask: sageAccent,
  },
  'moody-green': {
    label: 'Moody green',
    description: 'Dark mottled forest green for the optional night variant.',
    dark: '#232b21',
    base: '#2f3a2c',
    light: '#4a5a40',
    accent: '#3c4a2a',
    accentAmount: 0.35,
    grain: 6,
    coarse: sageCoarse(1.25),
    fine: sageFine,
    detail: sageDetail,
    accentMask: sageAccent,
  },
  grass: {
    label: 'Grass',
    description: 'Brighter greens with fine directional blade noise.',
    dark: '#4c6a33',
    base: '#6d8c48',
    light: '#94b167',
    grain: 6,
    coarse: grassCoarse,
    fine: grassFine,
    detail: (tone, size, seed) => {
      scratches(tone, size, new Rng(seed ^ 0x4411), {
        count: Math.round((size / 256) * 130),
        length: [0.01, 0.045],
        radius: [size / 1600, size / 800],
        amount: [-0.16, 0.16],
        dir: -Math.PI / 2,
        spread: 0.45,
      });
    },
  },
  meadow: {
    label: 'Meadow',
    description: 'Pale open grassland with faint mowing bands.',
    dark: '#96b57c',
    base: '#b3ce97',
    light: '#d2e3b8',
    grain: 5,
    coarse: meadowCoarse,
    fine: meadowFine,
  },
  sand: {
    label: 'Sand',
    description: 'Warm sandy path fill with wind ripples and grit.',
    dark: '#c2b083',
    base: '#d9cfae',
    light: '#ece2c6',
    grain: 8,
    coarse: sandCoarse,
    fine: sandFine,
  },
  water: {
    label: 'Water',
    description: 'Desaturated slate blue-grey with soft ripples.',
    dark: '#5e7385',
    base: '#7f95a6',
    light: '#a2b4c0',
    accent: '#6f8f92',
    accentAmount: 0.28,
    grain: 4,
    coarse: waterCoarse,
    accentMask: waterAccent,
  },
  soil: {
    label: 'Soil',
    description: 'Turned earth — clods, small stones, dark crevices.',
    dark: '#43362a',
    base: '#65523e',
    light: '#8b7157',
    accent: '#7a4f33',
    accentAmount: 0.3,
    grain: 9,
    coarse: soilCoarse,
    fine: soilFine,
    accentMask: soilAccent,
  },
  gravel: {
    label: 'Gravel',
    description: 'Packed crushed stone, lit from the north-west.',
    dark: '#6b6862',
    base: '#97948c',
    light: '#c3bfb5',
    grain: 9,
    coarse: gravelCoarse,
    fine: gravelFine,
  },
  paper: {
    label: 'Paper',
    description: 'Warm off-white presentation stock with visible fibres.',
    dark: '#e6e0d2',
    base: '#f4f1e8',
    light: '#fdfbf5',
    accent: '#e8ddc4',
    accentAmount: 0.22,
    grain: 4,
    coarse: paperCoarse,
    fine: paperFine,
    detail: paperDetail,
    accentMask: paperAccent,
  },
  concrete: {
    label: 'Concrete',
    description: 'Cast concrete — blotchy, porous, hairline cracks.',
    dark: '#a6a39c',
    base: '#c4c1ba',
    light: '#dedbd4',
    grain: 7,
    coarse: concreteCoarse,
    fine: concreteFine,
    detail: concreteDetail,
  },
  canopy: {
    label: 'Canopy',
    description: 'Massed tree-crown foliage for filling wooded areas.',
    dark: '#3b5228',
    base: '#55703a',
    light: '#83a45c',
    grain: 6,
    coarse: canopyCoarse,
    fine: canopyFine,
  },
};

/** Every built-in texture id, in a sensible presentation order. */
export const TEXTURE_IDS: readonly BuiltinTextureId[] = [
  'sage',
  'grass',
  'meadow',
  'canopy',
  'water',
  'sand',
  'soil',
  'gravel',
  'concrete',
  'paper',
  'moody-green',
];

export interface TextureInfo {
  id: BuiltinTextureId;
  label: string;
  description: string;
  /** The palette's mid colour — handy as a UI swatch before the tile exists. */
  baseColor: string;
}

/** Human-facing metadata for the layer panel's texture picker. */
export const TEXTURE_INFO: readonly TextureInfo[] = TEXTURE_IDS.map((id) => ({
  id,
  label: RECIPES[id].label,
  description: RECIPES[id].description,
  baseColor: RECIPES[id].base,
}));

/** Default tile edge, in px. Power of two so WebGL can use `REPEAT`. */
export const DEFAULT_TEXTURE_SIZE = 1024;

/**
 * What an unresolvable texture id degrades to. `sage` is the reference ground
 * (`samples/STYLE-NOTE.md`), so a project that names a missing import still
 * renders as a plausible plan rather than as nothing.
 */
export const FALLBACK_TEXTURE_ID = 'sage' satisfies BuiltinTextureId;

/** True when `id` names a built-in recipe rather than an import. */
export function isBuiltinTexture(id: string): id is BuiltinTextureId {
  return Object.prototype.hasOwnProperty.call(RECIPES, id);
}

function roundPow2(n: number): number {
  const clamped = Math.max(16, Math.min(4096, Math.round(n)));
  return 2 ** Math.round(Math.log2(clamped));
}

/** Stable per-texture default seed, so `getTexture('sage')` needs no arguments. */
export function defaultSeed(kind: TextureId): number {
  return seedFromString(`plan-render:texture:${kind}`);
}

/* ------------------------------------------------------------------ */
/* Generation                                                          */
/* ------------------------------------------------------------------ */

/**
 * DOM-free core: build the raw RGBA tile.
 *
 * Use this in Node (see `scripts/preview-assets.ts`) or in a worker that wants
 * the bytes rather than an `ImageBitmap`.
 */
export function generateTextureData(req: TextureRequest): RgbaImage {
  const kind = req.kind;
  if (isCustomId(kind)) {
    // Imported bitmaps live in IndexedDB and are resolved asynchronously by
    // `generateTexture`. There is deliberately no DOM-free/synchronous path for
    // them — see the module header of `imported.ts`.
    throw new Error(`assets: "${kind}" is an imported texture — use generateTexture()`);
  }
  const recipe = RECIPES[kind];
  if (!recipe) throw new Error(`assets: unknown texture "${String(kind)}"`);

  const size = roundPow2(req.size || DEFAULT_TEXTURE_SIZE);
  const seed = (req.seed ?? defaultSeed(kind)) >>> 0;
  const res = Math.min(size, COARSE_RES);

  /* --- tone field --------------------------------------------------- */
  const tone = upsample(coarseField(res, seed, recipe.coarse), res, size);
  const fine = recipe.fine;
  if (fine) {
    const inv = 1 / size;
    for (let y = 0; y < size; y++) {
      const v = (y + 0.5) * inv;
      const row = y * size;
      for (let x = 0; x < size; x++) {
        tone[row + x] = (tone[row + x] as number) + fine((x + 0.5) * inv, v, size, seed);
      }
    }
  }
  recipe.detail?.(tone, size, seed);
  clampField(tone);

  /* --- accent mask -------------------------------------------------- */
  const accent = recipe.accentMask
    ? upsample(coarseField(res, seed, recipe.accentMask), res, size)
    : null;

  /* --- palette ------------------------------------------------------ */
  let dark = hexToRgb(recipe.dark);
  let base = hexToRgb(recipe.base);
  let light = hexToRgb(recipe.light);
  let accentColor: Rgb | null = recipe.accent ? hexToRgb(recipe.accent) : null;

  if (req.color) {
    const target = hexToRgb(req.color);
    const from = base;
    dark = retint(dark, from, target);
    light = retint(light, from, target);
    if (accentColor) accentColor = retint(accentColor, from, target);
    base = target;
  }

  const accentAmount = accentColor ? (recipe.accentAmount ?? 0.3) : 0;
  const grainAmp = recipe.grain;
  const grainSeed = seed ^ 0x5eed1e;

  /* --- colourise ---------------------------------------------------- */
  // Hand-inlined `ramp3` + `mixRgb`: at 1024² this loop runs a million times,
  // and the tuple allocations those helpers make dominated the whole generator.
  const img = createImage(size, size);
  const out = img.data;
  const [dr, dg, db] = dark;
  const [br, bg, bb] = base;
  const [lr, lg, lb] = light;
  const ar = accentColor ? accentColor[0] : 0;
  const ag = accentColor ? accentColor[1] : 0;
  const ab = accentColor ? accentColor[2] : 0;
  const useAccent = accentColor !== null && accent !== null;

  for (let y = 0; y < size; y++) {
    const row = y * size;
    for (let x = 0; x < size; x++) {
      const i = row + x;
      const t = tone[i] as number;
      let r: number;
      let g: number;
      let b: number;
      if (t < 0.5) {
        const m = t * 2;
        r = dr + (br - dr) * m;
        g = dg + (bg - dg) * m;
        b = db + (bb - db) * m;
      } else {
        const m = (t - 0.5) * 2;
        r = br + (lr - br) * m;
        g = bg + (lg - bg) * m;
        b = bb + (lb - bb) * m;
      }
      if (useAccent) {
        const a = clamp(accent![i] as number, 0, 1) * accentAmount;
        if (a > 0) {
          r += (ar - r) * a;
          g += (ag - g) * a;
          b += (ab - b) * a;
        }
      }
      const n = grainAt(x, y, grainSeed) * grainAmp;
      const k = i * 4;
      out[k] = r * 255 + n;
      out[k + 1] = g * 255 + n;
      out[k + 2] = b * 255 + n;
      out[k + 3] = 255;
    }
  }

  return img;
}

/* ------------------------------------------------------------------ */
/* Cache + public API                                                  */
/* ------------------------------------------------------------------ */

function cacheKey(kind: TextureId, seed: number, size: number, color?: string): string {
  return `${kind}|${seed >>> 0}|${size}|${color ?? ''}`;
}

/**
 * Cache budgets.
 *
 * These are keyed by `(kind, seed, size, colour)` and the engine derives `size`
 * from the zoom level, so a session that pans and zooms mints new keys forever.
 * A 2048² tile is 16 MB as an `RgbaImage` and 16 MB again as an `ImageBitmap`,
 * so unbounded maps here were the largest single retention in the app. LRU by
 * bytes keeps the working set (the handful of tiles the current view needs)
 * while letting old resolutions go.
 */
const DATA_CACHE_BYTES = 96 * 1024 * 1024;
const BITMAP_CACHE_BYTES = 128 * 1024 * 1024;
const CANVAS_CACHE_BYTES = 64 * 1024 * 1024;
const THUMB_CACHE_ENTRIES = 64;

const dataCache = new LruCache<RgbaImage>({ maxCost: DATA_CACHE_BYTES, maxEntries: 48, minEntries: 2 });
const bitmapCache = new LruCache<Promise<ImageBitmap>>({
  maxCost: BITMAP_CACHE_BYTES,
  maxEntries: 48,
  minEntries: 2,
});
const canvasCache = new LruCache<HTMLCanvasElement | OffscreenCanvas>({
  maxCost: CANVAS_CACHE_BYTES,
  maxEntries: 16,
  minEntries: 1,
});
const thumbCache = new LruCache<RgbaImage>({ maxCost: THUMB_CACHE_ENTRIES });

function normalize(req: TextureRequest): Required<Omit<TextureRequest, 'color'>> & {
  color?: string;
} {
  const out: Required<Omit<TextureRequest, 'color'>> & { color?: string } = {
    kind: req.kind,
    seed: (req.seed ?? defaultSeed(req.kind)) >>> 0,
    size: roundPow2(req.size || DEFAULT_TEXTURE_SIZE),
  };
  if (req.color) out.color = req.color;
  return out;
}

/** Cached DOM-free tile. Repeated calls with the same request share one buffer. */
export function getTextureData(req: TextureRequest): RgbaImage {
  const n = normalize(req);
  const key = cacheKey(n.kind, n.seed, n.size, n.color);
  let img = dataCache.get(key);
  if (!img) {
    img = generateTextureData(n);
    dataCache.set(key, img, img.width * img.height * 4);
  }
  return img;
}

/**
 * The contract entry point (`CONTRACTS.md` §6): a seamless, deterministic,
 * power-of-two `ImageBitmap`, cached by `(kind, seed, size, color)`.
 */
export const generateTexture: GenerateTexture = (req: TextureRequest) => {
  const n = normalize(req);
  const key = cacheKey(n.kind, n.seed, n.size, n.color);
  let promise = bitmapCache.get(key);
  if (!promise) {
    promise = (
      isCustomId(n.kind) ? importedTile(n.kind, n.size) : toImageBitmap(getTextureData(n))
    ).catch((err: unknown) => {
      bitmapCache.delete(key);
      throw err;
    });
    bitmapCache.set(key, promise, n.size * n.size * 4);
  }
  return promise;
};

/**
 * Resolve `custom:<hash>` against the imported-asset store, falling back to the
 * reference ground texture when the browser has never seen that hash.
 *
 * A project file that names an import nobody has restored must still render —
 * degrading to `sage` with a warning is the same contract `parseProject` uses
 * for an unknown id (see `src/core/project.ts`).
 */
async function importedTile(id: TextureId, size: number): Promise<ImageBitmap> {
  try {
    await awaitPendingRestore();
    return await resolveImportedTexture(id, size);
  } catch (err) {
    console.warn(`plan-render: ${String(err)} — falling back to "${FALLBACK_TEXTURE_ID}"`);
    return await toImageBitmap(
      getTextureData({ kind: FALLBACK_TEXTURE_ID, seed: defaultSeed(FALLBACK_TEXTURE_ID), size }),
    );
  }
}

export interface TextureOptions {
  seed?: number;
  size?: number;
  color?: string;
}

/** Registry shorthand: `getTexture('sage')` → cached 1024² seamless bitmap. */
export function getTexture(id: TextureId, opts: TextureOptions = {}): Promise<ImageBitmap> {
  return generateTexture({
    kind: id,
    seed: opts.seed ?? defaultSeed(id),
    size: opts.size ?? DEFAULT_TEXTURE_SIZE,
    ...(opts.color ? { color: opts.color } : {}),
  });
}

/** Cached canvas form — what Canvas2D wants for `ctx.createPattern(…, 'repeat')`. */
export function getTextureCanvas(
  id: TextureId,
  opts: TextureOptions = {},
): HTMLCanvasElement | OffscreenCanvas {
  const n = normalize({
    kind: id,
    seed: opts.seed ?? defaultSeed(id),
    size: opts.size ?? DEFAULT_TEXTURE_SIZE,
    ...(opts.color ? { color: opts.color } : {}),
  });
  const key = cacheKey(n.kind, n.seed, n.size, n.color);
  let canvas = canvasCache.get(key);
  if (!canvas) {
    canvas = toCanvas(getTextureData(n));
    canvasCache.set(key, canvas, n.size * n.size * 4);
  }
  return canvas;
}

/** Small square preview of a texture — DOM-free, for a swatch grid. */
export function getTextureThumbnailData(
  id: TextureId,
  thumbSize = 96,
  opts: TextureOptions = {},
): RgbaImage {
  const key = `${cacheKey(id, opts.seed ?? defaultSeed(id), opts.size ?? 256, opts.color)}@${thumbSize}`;
  let thumb = thumbCache.get(key);
  if (!thumb) {
    // A thumbnail never needs the full tile — render at a modest size.
    const src = getTextureData({
      kind: id,
      seed: opts.seed ?? defaultSeed(id),
      size: opts.size ?? 256,
      ...(opts.color ? { color: opts.color } : {}),
    });
    thumb = downscale(src, thumbSize);
    thumbCache.set(key, thumb);
  }
  return thumb;
}

/** Browser thumbnail. */
export function getTextureThumbnail(
  id: TextureId,
  thumbSize = 96,
  opts: TextureOptions = {},
): Promise<ImageBitmap> {
  return toImageBitmap(getTextureThumbnailData(id, thumbSize, opts));
}

/**
 * Drop every cached tile whose id is an import.
 *
 * An import landing, being re-tiled under another seamless mode, or being
 * deleted all change what a `custom:` id resolves to — including the case where
 * it previously resolved to the {@link FALLBACK_TEXTURE_ID} because the hash was
 * unknown. Built-in tiles are deterministic and are left alone.
 */
function dropCustomTiles(): void {
  for (const cache of [dataCache, bitmapCache, canvasCache, thumbCache] as {
    entries(): IterableIterator<[string, unknown]>;
    delete(key: string): boolean;
  }[]) {
    for (const [key] of [...cache.entries()]) {
      if (isCustomId(key)) cache.delete(key);
    }
  }
}

onImportedAssetsChanged(dropCustomTiles);

/** Drop every cached tile (e.g. before a memory-sensitive giant export). */
export function clearTextureCache(): void {
  dataCache.clear();
  bitmapCache.clear();
  canvasCache.clear();
  thumbCache.clear();
}
