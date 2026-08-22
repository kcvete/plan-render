/**
 * Procedural top-down tree sprites.
 *
 * Contract: `CONTRACTS.md` §6 — `generateTreeSprites({set, seed, size, count})`
 * resolves to `TreeSprite[]`, each `{ canopy, shadow, radius }`, drawn centred
 * with a soft, slightly ragged alpha edge. The engine replaces the plan's
 * filled circles with these and offsets `shadow` underneath.
 *
 * How a canopy is built (all in one scalar height field, no canvas drawing):
 *
 *   1. scatter 5–11 overlapping **clumps** — soft domes whose radius is
 *      modulated by angular noise, so the silhouette is lumpy, not circular;
 *   2. sum them into a height field `h`, remembering which clump owns each
 *      pixel so clumps can carry slightly different greens;
 *   3. threshold `h` against a high-frequency noise to get a **ragged alpha**
 *      edge, then feather the last pixel or two;
 *   4. shade: differentiate `h` into a normal and light it from the **NW**,
 *      add ambient occlusion in the gaps and a dark rim to the **SE**;
 *   5. blur the alpha into a separate, softer **shadow** blob.
 *
 * Every random draw comes from the seeded `Rng`, so a `(set, seed, size,
 * count)` request always produces identical pixels.
 */
import { LruCache } from '../core/lru.ts';
import type { GenerateTreeSprites, SpriteRequest, SpriteSetId, TreeSprite } from '../types.ts';
import { clamp, fbm2, smoothstep } from './noise.ts';
import {
  blurField,
  createImage,
  hexToRgb,
  mixRgb,
  toImageBitmap,
  type Rgb,
  type RgbaImage,
} from './raster.ts';
import { Rng, seedFromString } from './rng.ts';

/* ------------------------------------------------------------------ */
/* Set definitions                                                     */
/* ------------------------------------------------------------------ */

interface SpriteSetDef {
  label: string;
  description: string;
  /** Foliage greens, dark → light. At least three. */
  greens: string[];
  /** Nominal canopy radius as a fraction of the sprite's half-size. */
  radiusFrac: [number, number];
  clumps: [number, number];
  /** How far clump centres wander from the middle, as a fraction of radius. */
  spread: number;
  /** Clump radius range, as a fraction of the canopy radius. */
  clumpFrac: [number, number];
  /** Angular lobes on each clump — high + deep reads as a conifer. */
  lobes: [number, number];
  lobeDepth: number;
  /** Extra height at the centre; conifers are cones, broadleaves are domes. */
  peak: number;
  /** Silhouette raggedness, 0..1. */
  ragged: number;
  /** Fine leaf speckle amplitude. */
  speckle: number;
  /** Relief strength for the lighting pass. */
  relief: number;
}

const SETS: Record<Exclude<SpriteSetId, 'mixed'>, SpriteSetDef> = {
  broadleaf: {
    label: 'Broadleaf',
    description: 'Round deciduous crowns — oak, chestnut, lime.',
    greens: ['#3d5729', '#4f6a3a', '#5f7d43', '#729350', '#87a862'],
    radiusFrac: [0.78, 0.86],
    clumps: [6, 11],
    spread: 0.44,
    clumpFrac: [0.42, 0.62],
    lobes: [4, 8],
    lobeDepth: 0.16,
    peak: 0.35,
    ragged: 0.55,
    speckle: 0.3,
    relief: 1,
  },
  conifer: {
    label: 'Conifer',
    description: 'Spiky evergreen crowns, dark and blue-green.',
    greens: ['#263a23', '#2f4728', '#3a562f', '#476639', '#567846'],
    radiusFrac: [0.76, 0.84],
    clumps: [3, 7],
    spread: 0.34,
    clumpFrac: [0.5, 0.82],
    lobes: [9, 16],
    lobeDepth: 0.3,
    peak: 1.05,
    ragged: 0.75,
    speckle: 0.22,
    relief: 1.35,
  },
  olive: {
    label: 'Olive',
    description: 'Silvery grey-green Mediterranean crowns.',
    // Warm-leaning grey-greens. A cooler set (more blue) reads as slate rather
    // than foliage once it sits on the sage ground — see samples/STYLE-NOTE.md,
    // which puts canopies in the #4f6a3a..#7a9a55 range.
    greens: ['#55663d', '#657548', '#758457', '#899669', '#9daa7e'],
    radiusFrac: [0.72, 0.82],
    clumps: [7, 12],
    spread: 0.48,
    clumpFrac: [0.38, 0.56],
    lobes: [5, 9],
    lobeDepth: 0.2,
    peak: 0.2,
    ragged: 0.6,
    speckle: 0.2,
    relief: 0.8,
  },
  shrub: {
    label: 'Shrub',
    description: 'Low bushes and hedge clumps — small and lumpy.',
    greens: ['#425e2c', '#547140', '#66854b', '#7d9c5c', '#94b071'],
    radiusFrac: [0.64, 0.76],
    clumps: [4, 8],
    spread: 0.5,
    clumpFrac: [0.4, 0.6],
    lobes: [3, 7],
    lobeDepth: 0.24,
    peak: 0.12,
    ragged: 0.7,
    speckle: 0.34,
    relief: 0.9,
  },
};

/** The order `mixed` cycles through. */
const MIXED_ORDER: Exclude<SpriteSetId, 'mixed'>[] = ['broadleaf', 'broadleaf', 'conifer', 'olive', 'shrub'];

export const SPRITE_SET_IDS: readonly SpriteSetId[] = [
  'broadleaf',
  'conifer',
  'olive',
  'shrub',
  'mixed',
];

export interface SpriteSetInfo {
  id: SpriteSetId;
  label: string;
  description: string;
}

export const SPRITE_SET_INFO: readonly SpriteSetInfo[] = [
  ...SPRITE_SET_IDS.filter((id): id is Exclude<SpriteSetId, 'mixed'> => id !== 'mixed').map((id) => ({
    id: id as SpriteSetId,
    label: SETS[id].label,
    description: SETS[id].description,
  })),
  { id: 'mixed', label: 'Mixed', description: 'A natural blend of all four families.' },
];

export const DEFAULT_SPRITE_SIZE = 128;
export const DEFAULT_SPRITE_COUNT = 12;

/** Stable per-set default seed. */
export function defaultSpriteSeed(set: SpriteSetId): number {
  return seedFromString(`plan-render:sprites:${set}`);
}

/* ------------------------------------------------------------------ */
/* Generation                                                          */
/* ------------------------------------------------------------------ */

/** DOM-free sprite: the same shape as `TreeSprite` but with raw RGBA buffers. */
export interface TreeSpriteData {
  canopy: RgbaImage;
  shadow: RgbaImage;
  /** Nominal canopy radius in sprite px (art is centred on `size / 2`). */
  radius: number;
  /** Which family this variant came from — useful when `set === 'mixed'`. */
  set: Exclude<SpriteSetId, 'mixed'>;
}

interface Clump {
  x: number;
  y: number;
  r: number;
  lobes: number;
  lobeDepth: number;
  phase: number;
  tone: number;
}

/** Smooth dome falloff: 1 at the centre, 0 at the rim, zero slope at both ends. */
function dome(t: number): number {
  if (t >= 1) return 0;
  const s = 1 - t * t;
  return s * s;
}

function buildSprite(def: SpriteSetDef, size: number, seed: number): TreeSpriteData {
  const rng = new Rng(seed);
  const half = size / 2;
  const radius = half * rng.range(def.radiusFrac[0], def.radiusFrac[1]);

  /* --- 1. scatter clumps ------------------------------------------- */
  const nClumps = Math.round(rng.range(def.clumps[0], def.clumps[1] + 0.999));
  const clumps: Clump[] = [];
  for (let i = 0; i < nClumps; i++) {
    // First clump anchors the middle; the rest ring around it.
    const a = i === 0 ? 0 : (i / nClumps) * Math.PI * 2 + rng.gauss() * 0.5;
    const d = i === 0 ? rng.next() * radius * 0.08 : radius * def.spread * Math.sqrt(rng.next());
    clumps.push({
      x: half + Math.cos(a) * d,
      y: half + Math.sin(a) * d,
      r: radius * rng.range(def.clumpFrac[0], def.clumpFrac[1]) * (i === 0 ? 1.15 : 1),
      lobes: Math.round(rng.range(def.lobes[0], def.lobes[1] + 0.999)),
      lobeDepth: def.lobeDepth * rng.range(0.7, 1.3),
      phase: rng.next() * Math.PI * 2,
      tone: rng.next(),
    });
  }

  /* --- 2. height field, coverage mask + clump ownership ------------- */
  // `h` (summed domes) drives the *shading*; `cov` (max of per-clump coverage)
  // drives the *silhouette*. Keeping them apart matters: thresholding the
  // summed height would shrink the crown far inside the clumps that built it,
  // and the sprite would waste most of its pixels on empty margin.
  const n = size * size;
  const h = new Float32Array(n);
  const cov = new Float32Array(n);
  const tone = new Float32Array(n);
  const invSize = 1 / size;
  let hMax = 1e-6;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const px = x + 0.5;
      const py = y + 0.5;

      let sum = 0;
      let cover = 0;
      let bestW = 0;
      let bestTone = 0.5;

      for (const c of clumps) {
        const dx = px - c.x;
        const dy = py - c.y;
        const d = Math.hypot(dx, dy);
        if (d > c.r * 1.6) continue;
        const ang = Math.atan2(dy, dx);
        // Angular lobes make the clump rim wavy rather than circular.
        const rr = c.r * (1 - c.lobeDepth * 0.5 + c.lobeDepth * 0.5 * Math.cos(c.lobes * ang + c.phase));
        const t = d / rr;
        const cw = smoothstep(1, 0.78, t);
        if (cw > cover) cover = cw;
        const w = dome(t);
        if (w <= 0) continue;
        sum += w;
        if (w > bestW) {
          bestW = w;
          bestTone = c.tone;
        }
      }

      // A central peak keeps the crown domed (broadleaf) or conical (conifer).
      const dc = Math.hypot(px - half, py - half) / radius;
      sum += def.peak * dome(clamp(dc, 0, 1));

      h[i] = sum;
      cov[i] = cover;
      tone[i] = bestTone;
      if (sum > hMax) hMax = sum;
    }
  }

  /* --- 3. ragged alpha --------------------------------------------- */
  const alpha = new Float32Array(n);
  const raggedSeed = seed ^ 0x51ce;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const u = x * invSize;
      const v = y * invSize;
      // Two noise scales: big bites out of the outline, fine fuzz on the edge.
      const rag =
        fbm2(u, v, { periodX: 13, octaves: 3, gain: 0.55, seed: raggedSeed }) * 0.6 +
        fbm2(u, v, { periodX: 31, octaves: 2, seed: raggedSeed ^ 0x99 }) * 0.4;
      // Hard outer limit so nothing touches the sprite border.
      const bound = smoothstep(1.2, 1.02, Math.hypot(x + 0.5 - half, y + 0.5 - half) / radius);
      alpha[i] = smoothstep(0.4, 0.62, (cov[i] as number) + rag * def.ragged * 0.17) * bound;
    }
  }
  // One light blur removes the stair-stepping without rounding off the lumps.
  blurField(alpha, size, size, Math.max(1, Math.round(size / 128)), false, 2);

  /* --- 3b. measure what the art actually covers --------------------- */
  // The engine scales `radius` onto the plan's detected circle radius, so
  // reporting the *design* radius rather than the painted one would make every
  // tree the wrong size. Blend the area-equivalent radius with the outermost
  // covered pixel: a lumpy crown should read a little larger than its area.
  let covered = 0;
  let maxD2 = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if ((alpha[y * size + x] as number) < 0.5) continue;
      covered++;
      const dx = x + 0.5 - half;
      const dy = y + 0.5 - half;
      const d2 = dx * dx + dy * dy;
      if (d2 > maxD2) maxD2 = d2;
    }
  }
  const effectiveRadius =
    covered > 0 ? Math.min(Math.sqrt(maxD2), Math.sqrt(covered / Math.PI) * 1.12) : radius;

  /* --- 4. shading --------------------------------------------------- */
  const greens: Rgb[] = def.greens.map(hexToRgb);
  const relief = def.relief * (size / 128) * 9;
  const lx = -0.6;
  const ly = -0.6;
  const lz = 0.53;
  const llen = Math.hypot(lx, ly, lz);

  const img = createImage(size, size);
  const out = img.data;
  const specSeed = seed ^ 0x7a1f;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const a = alpha[i] as number;
      if (a <= 0.002) continue;

      const xm = x > 0 ? x - 1 : x;
      const xp = x < size - 1 ? x + 1 : x;
      const ym = y > 0 ? y - 1 : y;
      const yp = y < size - 1 ? y + 1 : y;
      const gx = ((h[y * size + xp] as number) - (h[y * size + xm] as number)) / hMax;
      const gy = ((h[yp * size + x] as number) - (h[ym * size + x] as number)) / hMax;

      let nx = -gx * relief;
      let ny = -gy * relief;
      const nl = Math.hypot(nx, ny, 1);
      nx /= nl;
      ny /= nl;
      const nz = 1 / nl;

      const lambert = clamp((nx * lx + ny * ly + nz * lz) / llen, 0, 1);
      const hn = clamp((h[i] as number) / hMax, 0, 1);
      // Gaps between clumps sit in shadow.
      const ao = 0.45 + 0.55 * smoothstep(0.08, 0.7, hn);

      const speckle =
        fbm2(x * invSize, y * invSize, {
          periodX: Math.max(8, Math.round(size / 3)),
          octaves: 2,
          seed: specSeed,
          basis: 'value',
        }) - 0.5;

      // Pick a green: clump tone + relief + speckle, then light it.
      let t = clamp(
        (tone[i] as number) * 0.35 + hn * 0.4 + lambert * 0.3 + speckle * def.speckle - 0.05,
        0,
        1,
      );
      // A dark rim to the SE grounds the crown against its shadow.
      const rim = smoothstep(0.55, 0.98, Math.hypot(x + 0.5 - half, y + 0.5 - half) / radius);
      const seFace = clamp((x - half + (y - half)) / (radius * 2), -1, 1);
      t -= rim * clamp(seFace, 0, 1) * 0.22;
      t = clamp(t, 0, 1);

      const gi = t * (greens.length - 1);
      const g0 = Math.min(greens.length - 1, Math.floor(gi));
      const g1 = Math.min(greens.length - 1, g0 + 1);
      let c = mixRgb(greens[g0] as Rgb, greens[g1] as Rgb, gi - g0);

      // Sun glint on the NW-facing tops, occlusion in the deep gaps.
      const glint = Math.pow(lambert, 3) * smoothstep(0.35, 0.9, hn);
      c = mixRgb(c, [0.88, 0.93, 0.7], glint * 0.28);
      c = mixRgb(c, [0.09, 0.13, 0.07], (1 - ao) * 0.5);

      const k = i * 4;
      out[k] = c[0] * 255;
      out[k + 1] = c[1] * 255;
      out[k + 2] = c[2] * 255;
      out[k + 3] = a * 255;
    }
  }

  /* --- 5. shadow blob ----------------------------------------------- */
  const shadowAlpha = Float32Array.from(alpha);
  blurField(shadowAlpha, size, size, Math.max(2, Math.round(size * 0.045)), false, 3);
  const shadow = createImage(size, size);
  const sOut = shadow.data;
  const shadowColor: Rgb = [0.16, 0.19, 0.13];
  for (let i = 0; i < n; i++) {
    const k = i * 4;
    sOut[k] = shadowColor[0] * 255;
    sOut[k + 1] = shadowColor[1] * 255;
    sOut[k + 2] = shadowColor[2] * 255;
    sOut[k + 3] = clamp((shadowAlpha[i] as number) * 1.15, 0, 1) * 0.62 * 255;
  }

  return { canopy: img, shadow, radius: effectiveRadius, set: 'broadleaf' };
}

/** Resolve which family variant `i` of a request should use. */
function setForIndex(set: SpriteSetId, i: number): Exclude<SpriteSetId, 'mixed'> {
  if (set !== 'mixed') return set;
  return MIXED_ORDER[i % MIXED_ORDER.length] as Exclude<SpriteSetId, 'mixed'>;
}

function roundPow2(n: number): number {
  const clamped = Math.max(16, Math.min(1024, Math.round(n)));
  return 2 ** Math.round(Math.log2(clamped));
}

/**
 * DOM-free core: build the raw sprite buffers.
 *
 * Deterministic — variant `i` is seeded from `(seed, i)`, so growing `count`
 * never reshuffles the variants that were already there.
 */
export function generateTreeSpriteData(req: SpriteRequest): TreeSpriteData[] {
  const size = roundPow2(req.size || DEFAULT_SPRITE_SIZE);
  const count = Math.max(1, Math.min(64, Math.round(req.count || DEFAULT_SPRITE_COUNT)));
  const seed = (req.seed ?? defaultSpriteSeed(req.set)) >>> 0;

  const out: TreeSpriteData[] = [];
  for (let i = 0; i < count; i++) {
    const family = setForIndex(req.set, i);
    const def = SETS[family];
    if (!def) throw new Error(`assets: unknown sprite set "${String(req.set)}"`);
    const sprite = buildSprite(def, size, (seed + i * 0x9e3779b1) >>> 0);
    sprite.set = family;
    out.push(sprite);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Cache + public API                                                  */
/* ------------------------------------------------------------------ */

function spriteKey(set: SpriteSetId, seed: number, size: number, count: number): string {
  return `${set}|${seed >>> 0}|${size}|${count}`;
}

/**
 * Byte budgets — a set is `count` canopies plus `count` shadows, so a 12-variant
 * 256² set is 6 MB, and every change of `symbols.seed` (a live inspector field)
 * asks for a brand-new set. Bounded LRU rather than an ever-growing map.
 */
const SPRITE_DATA_BYTES = 64 * 1024 * 1024;
const SPRITE_BITMAP_BYTES = 96 * 1024 * 1024;

const dataCache = new LruCache<TreeSpriteData[]>({
  maxCost: SPRITE_DATA_BYTES,
  maxEntries: 16,
  minEntries: 1,
});
const bitmapCache = new LruCache<Promise<TreeSprite[]>>({
  maxCost: SPRITE_BITMAP_BYTES,
  maxEntries: 16,
  minEntries: 1,
});

/** Bytes one sprite set occupies (canopy + shadow per variant). */
function spriteSetBytes(size: number, count: number): number {
  return size * size * 4 * 2 * count;
}

function normalize(req: SpriteRequest): Required<SpriteRequest> {
  return {
    set: req.set,
    seed: (req.seed ?? defaultSpriteSeed(req.set)) >>> 0,
    size: roundPow2(req.size || DEFAULT_SPRITE_SIZE),
    count: Math.max(1, Math.min(64, Math.round(req.count || DEFAULT_SPRITE_COUNT))),
  };
}

/** Cached DOM-free sprite set. */
export function getTreeSpriteData(req: SpriteRequest): TreeSpriteData[] {
  const n = normalize(req);
  const key = spriteKey(n.set, n.seed, n.size, n.count);
  let sprites = dataCache.get(key);
  if (!sprites) {
    sprites = generateTreeSpriteData(n);
    dataCache.set(key, sprites, spriteSetBytes(n.size, n.count));
  }
  return sprites;
}

/** The contract entry point (`CONTRACTS.md` §6). Cached per request. */
export const generateTreeSprites: GenerateTreeSprites = (req: SpriteRequest) => {
  const n = normalize(req);
  const key = spriteKey(n.set, n.seed, n.size, n.count);
  let promise = bitmapCache.get(key);
  if (!promise) {
    promise = Promise.all(
      getTreeSpriteData(n).map(async (s) => ({
        canopy: await toImageBitmap(s.canopy),
        shadow: await toImageBitmap(s.shadow),
        radius: s.radius,
      })),
    ).catch((err: unknown) => {
      bitmapCache.delete(key);
      throw err;
    });
    bitmapCache.set(key, promise, spriteSetBytes(n.size, n.count));
  }
  return promise;
};

export interface SpriteOptions {
  seed?: number;
  size?: number;
  count?: number;
}

/** Registry shorthand: `getTreeSprites('mixed')` → 12 cached 128² variants. */
export function getTreeSprites(set: SpriteSetId, opts: SpriteOptions = {}): Promise<TreeSprite[]> {
  return generateTreeSprites({
    set,
    seed: opts.seed ?? defaultSpriteSeed(set),
    size: opts.size ?? DEFAULT_SPRITE_SIZE,
    count: opts.count ?? DEFAULT_SPRITE_COUNT,
  });
}

/**
 * Pick a variant for one plan item, deterministically.
 *
 * The engine calls this with the item's index so pan/zoom and re-export always
 * land on the same tree — the determinism requirement in `CONTRACTS.md` §5.
 */
export function pickSprite<T>(sprites: readonly T[], seed: number, index: number): T {
  const rng = new Rng((seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0);
  return sprites[rng.int(sprites.length)] as T;
}

/** Drop cached sprite sets. */
export function clearSpriteCache(): void {
  dataCache.clear();
  bitmapCache.clear();
}
