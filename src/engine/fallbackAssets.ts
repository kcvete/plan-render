/**
 * Built-in procedural textures and tree sprites.
 *
 * `src/assets/*` is owned by the assets agent and is the *real* implementation.
 * The engine must not import it (module boundary + it may not exist yet), so it
 * ships this self-contained fallback instead: the renderer is testable and the
 * app is never blank. The integrator swaps the real one in with
 * `setAssetProvider({ generateTexture, generateTreeSprites })` — see `assets.ts`.
 *
 * Deterministic: same `seed` → same bytes. No network, no binary assets.
 */

import type {
  GenerateTexture,
  GenerateTreeSprites,
  SpriteRequest,
  SpriteSetId,
  TextureId,
  TextureRequest,
  TreeSprite,
} from '../types';
import { createCanvas, get2d } from './canvas';
import { mixRgb, parseHex } from './color';
import { fbm2D } from './noise';
import { hashInts, mulberry32 } from './rng';

/* ------------------------------------------------------------------ */
/* Palettes — see samples/STYLE-NOTE.md                                */
/* ------------------------------------------------------------------ */

interface TexturePalette {
  base: string;
  light: string;
  dark: string;
  /** Fine per-pixel grain amount, 0..1. */
  grain: number;
  /** Low-frequency patch scale, in lattice cells across the tile. */
  patchCells: number;
  /** Medium detail scale. */
  detailCells: number;
  /** Faint directional scratches (paper / sage). */
  scratches: number;
}

const PALETTES: Record<TextureId, TexturePalette> = {
  sage: {
    base: '#9aa882',
    light: '#b8c4a0',
    dark: '#7f8c66',
    grain: 0.09,
    patchCells: 11,
    detailCells: 37,
    scratches: 0.035,
  },
  grass: {
    base: '#6f8f4e',
    light: '#86a862',
    dark: '#54703a',
    grain: 0.12,
    patchCells: 13,
    detailCells: 41,
    scratches: 0,
  },
  meadow: {
    base: '#afd9aa',
    light: '#c9e4c0',
    dark: '#93c48c',
    grain: 0.07,
    patchCells: 9,
    detailCells: 29,
    scratches: 0,
  },
  sand: {
    base: '#d6c79a',
    light: '#e6dab6',
    dark: '#bfae7f',
    grain: 0.1,
    patchCells: 9,
    detailCells: 31,
    scratches: 0.03,
  },
  water: {
    base: '#7f95a6',
    light: '#93a8b8',
    dark: '#5e7385',
    grain: 0.04,
    patchCells: 7,
    detailCells: 19,
    scratches: 0,
  },
  soil: {
    base: '#8a6f4e',
    light: '#a2855f',
    dark: '#6d573c',
    grain: 0.13,
    patchCells: 5,
    detailCells: 26,
    scratches: 0,
  },
  gravel: {
    base: '#b6b2a8',
    light: '#cbc7bd',
    dark: '#949086',
    grain: 0.22,
    patchCells: 8,
    detailCells: 48,
    scratches: 0,
  },
  paper: {
    base: '#f6f3ec',
    light: '#fdfbf6',
    dark: '#eae5da',
    grain: 0.045,
    patchCells: 7,
    detailCells: 23,
    scratches: 0.06,
  },
  concrete: {
    base: '#cfcbc4',
    light: '#dedad3',
    dark: '#b4b0a8',
    grain: 0.08,
    patchCells: 4,
    detailCells: 20,
    scratches: 0.04,
  },
  canopy: {
    base: '#5d7d40',
    light: '#7a9a55',
    dark: '#3f5a2b',
    grain: 0.16,
    patchCells: 7,
    detailCells: 30,
    scratches: 0,
  },
  'moody-green': {
    base: '#2b3a24',
    light: '#3c5030',
    dark: '#1e2a19',
    grain: 0.1,
    patchCells: 11,
    detailCells: 29,
    scratches: 0.03,
  },
};

/* ------------------------------------------------------------------ */
/* Noise fields                                                        */
/* ------------------------------------------------------------------ */

/**
 * fBm sampled on a coarse `res × res` lattice. Evaluating the full fBm per
 * pixel of a 2048² tile costs tens of millions of hashes; sampling coarsely and
 * interpolating is visually identical for low-frequency content and ~30× faster.
 */
function noiseField(res: number, cells: number, seed: number, octaves: number): Float32Array {
  const out = new Float32Array(res * res);
  const period = Math.max(1, Math.round(cells));
  const k = period / res;
  for (let y = 0; y < res; y++) {
    for (let x = 0; x < res; x++) {
      out[y * res + x] = fbm2D(x * k, y * k, period, seed, { octaves });
    }
  }
  return out;
}

/** Bilinear sample of a wrapping field at normalised `(u, v)`. */
function sampleField(field: Float32Array, res: number, u: number, v: number): number {
  const fx = u * res;
  const fy = v * res;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const xa = ((x0 % res) + res) % res;
  const ya = ((y0 % res) + res) % res;
  const xb = (xa + 1) % res;
  const yb = (ya + 1) % res;
  const n00 = field[ya * res + xa];
  const n10 = field[ya * res + xb];
  const n01 = field[yb * res + xa];
  const n11 = field[yb * res + xb];
  const a = n00 + (n10 - n00) * tx;
  const b = n01 + (n11 - n01) * tx;
  return a + (b - a) * ty;
}

/* ------------------------------------------------------------------ */
/* Textures                                                            */
/* ------------------------------------------------------------------ */

export const generateTextureFallback: GenerateTexture = async (
  req: TextureRequest,
): Promise<ImageBitmap> => {
  const size = Math.max(16, 1 << Math.round(Math.log2(req.size)));
  const palette = PALETTES[req.kind] ?? PALETTES.sage;
  const base = parseHex(req.color ?? palette.base);
  const light = mixRgb(parseHex(palette.light), base, req.color ? 0.45 : 0);
  const dark = mixRgb(parseHex(palette.dark), base, req.color ? 0.45 : 0);

  const fieldRes = Math.min(size, 192);
  const patch = noiseField(fieldRes, palette.patchCells, req.seed, 4);
  const detail = noiseField(fieldRes, palette.detailCells, req.seed ^ 0x5f3a, 3);

  const data = new Uint8ClampedArray(size * size * 4);
  const invSize = 1 / size;
  let p = 0;
  for (let y = 0; y < size; y++) {
    const v = y * invSize;
    for (let x = 0; x < size; x++) {
      const u = x * invSize;
      // Cloudy patches. The push past 0..1 gives the tile genuinely light and
      // genuinely dark regions rather than uniform mush — but stays mild, since
      // a high-contrast low-frequency field becomes a recognisable motif the
      // moment the tile repeats across a page.
      const t = clamp01((sampleField(patch, fieldRes, u, v) - 0.5) * 1.7 + 0.5);
      let col = t < 0.5 ? mixRgb(dark, base, t * 2) : mixRgb(base, light, (t - 0.5) * 2);

      const d = (sampleField(detail, fieldRes, u, v) - 0.5) * 0.28;
      const g = (hashInts(x, y, req.seed) / 4294967296 - 0.5) * palette.grain;
      const f = 1 + d + g;
      col = { r: col.r * f, g: col.g * f, b: col.b * f };

      if (palette.scratches > 0) {
        const s = scratch(u, v, req.seed) * palette.scratches;
        col = { r: col.r * (1 - s), g: col.g * (1 - s), b: col.b * (1 - s) };
      }

      data[p] = col.r;
      data[p + 1] = col.g;
      data[p + 2] = col.b;
      data[p + 3] = 255;
      p += 4;
    }
  }
  return await createImageBitmap(new ImageData(data, size, size));
};

/**
 * A few faint diagonal streaks. Wraps because the sines use integer periods;
 * the frequencies are kept high and the ridges narrow so the streaks read as
 * paper texture rather than as a pattern that repeats with the tile.
 */
function scratch(u: number, v: number, seed: number): number {
  let acc = 0;
  for (let i = 0; i < 5; i++) {
    const rnd = mulberry32(hashInts(seed, i, 0x9e37));
    const kx = 3 + Math.floor(rnd() * 9);
    const ky = 3 + Math.floor(rnd() * 9);
    const phase = rnd() * Math.PI * 2;
    const s = Math.sin((u * kx + v * ky) * Math.PI * 2 + phase);
    acc += Math.pow(Math.max(0, Math.abs(s) * 2 - 1), 26);
  }
  return Math.min(1, acc);
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/* ------------------------------------------------------------------ */
/* Tree sprites                                                        */
/* ------------------------------------------------------------------ */

interface SpritePalette {
  /** Shadow side of the canopy. */
  dark: string;
  mid: string;
  /** NW-facing highlight. */
  light: string;
  /** Lobe count range. */
  lobes: [number, number];
  /** How far the lobes sit from centre, as a fraction of the radius. */
  spread: number;
  /** Lobe radius as a fraction of the canopy radius. */
  lobeSize: number;
  /** Foliage speckle amount. */
  speckle: number;
}

const SPRITE_PALETTES: Record<Exclude<SpriteSetId, 'mixed'>, SpritePalette> = {
  broadleaf: {
    dark: '#3d5730',
    mid: '#5b7a3f',
    light: '#88a75d',
    lobes: [6, 9],
    spread: 0.42,
    lobeSize: 0.5,
    speckle: 0.2,
  },
  conifer: {
    dark: '#28402a',
    mid: '#3d5a34',
    light: '#5f7f42',
    lobes: [9, 13],
    spread: 0.5,
    lobeSize: 0.34,
    speckle: 0.26,
  },
  olive: {
    dark: '#5a6a49',
    mid: '#7b8c62',
    light: '#a3b087',
    lobes: [5, 8],
    spread: 0.4,
    lobeSize: 0.48,
    speckle: 0.15,
  },
  shrub: {
    dark: '#4a6234',
    mid: '#6b8a45',
    light: '#96b268',
    lobes: [4, 6],
    spread: 0.34,
    lobeSize: 0.55,
    speckle: 0.24,
  },
};

const SPRITE_SETS: Exclude<SpriteSetId, 'mixed'>[] = ['broadleaf', 'conifer', 'olive', 'shrub'];

export const generateTreeSpritesFallback: GenerateTreeSprites = async (
  req: SpriteRequest,
): Promise<TreeSprite[]> => {
  const size = Math.max(24, Math.round(req.size));
  const count = Math.max(1, Math.round(req.count));
  const out: TreeSprite[] = [];
  for (let i = 0; i < count; i++) {
    const setId =
      req.set === 'mixed' ? SPRITE_SETS[i % SPRITE_SETS.length] : req.set;
    out.push(await makeSprite(SPRITE_PALETTES[setId], size, hashInts(req.seed, i)));
  }
  return out;
};

async function makeSprite(
  palette: SpritePalette,
  size: number,
  seed: number,
): Promise<TreeSprite> {
  const rnd = mulberry32(seed);
  const cx = size / 2;
  const cy = size / 2;
  // Leave room for the soft edge so the canopy never clips the sprite bounds.
  const radius = size * 0.44;

  const lobeCount =
    palette.lobes[0] + Math.floor(rnd() * (palette.lobes[1] - palette.lobes[0] + 1));
  const lobes: { x: number; y: number; r: number }[] = [];
  const start = rnd() * Math.PI * 2;
  for (let i = 0; i < lobeCount; i++) {
    const a = start + (i / lobeCount) * Math.PI * 2 + (rnd() - 0.5) * 0.5;
    const d = radius * palette.spread * (0.75 + rnd() * 0.5);
    lobes.push({
      x: cx + Math.cos(a) * d,
      y: cy + Math.sin(a) * d,
      r: radius * palette.lobeSize * (0.8 + rnd() * 0.45),
    });
  }
  lobes.push({ x: cx, y: cy, r: radius * 0.62 });

  const fieldRes = 48;
  const foliage = noiseField(fieldRes, 9, seed ^ 0x1234, 3);

  const dark = parseHex(palette.dark);
  const mid = parseHex(palette.mid);
  const light = parseHex(palette.light);

  const canopy = new Uint8ClampedArray(size * size * 4);
  let p = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Soft union of the lobes: a smooth max keeps the silhouette organic.
      let cover = 0;
      for (const lobe of lobes) {
        const dx = x + 0.5 - lobe.x;
        const dy = y + 0.5 - lobe.y;
        const d = Math.sqrt(dx * dx + dy * dy) / lobe.r;
        const c = 1 - smoothstep(0.72, 1.06, d);
        if (c > cover) cover = c;
      }
      if (cover > 0.002) {
        const n = sampleField(foliage, fieldRes, x / size, y / size);
        // Light from the north-west, plus foliage break-up.
        const dx = (x + 0.5 - cx) / radius;
        const dy = (y + 0.5 - cy) / radius;
        const lam = clamp01(0.5 - (dx + dy) * 0.42);
        const shade = clamp01(lam * 0.72 + n * palette.speckle * 2 - palette.speckle * 0.5);
        const col = shade < 0.5 ? mixRgb(dark, mid, shade * 2) : mixRgb(mid, light, (shade - 0.5) * 2);
        // Darken the rim so the canopy reads as a dome, not a sticker.
        const rim = 1 - 0.28 * smoothstep(0.55, 1, Math.sqrt(dx * dx + dy * dy));
        const alpha = Math.round(clamp01(cover * 1.15) * 255);
        canopy[p] = col.r * rim;
        canopy[p + 1] = col.g * rim;
        canopy[p + 2] = col.b * rim;
        canopy[p + 3] = alpha;
      }
      p += 4;
    }
  }

  return {
    canopy: await createImageBitmap(new ImageData(canopy, size, size)),
    shadow: await makeShadowBlob(size),
    radius,
  };
}

/** A soft, slightly squashed blob — the engine offsets it along the sun vector. */
async function makeShadowBlob(size: number): Promise<ImageBitmap> {
  const canvas = createCanvas(size, size);
  const ctx = get2d(canvas);
  const g = ctx.createRadialGradient(size / 2, size / 2, size * 0.05, size / 2, size / 2, size * 0.5);
  g.addColorStop(0, 'rgba(0,0,0,0.85)');
  g.addColorStop(0.55, 'rgba(0,0,0,0.45)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  return await createImageBitmap(canvas);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}
