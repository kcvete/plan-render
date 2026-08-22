/**
 * Symbol replacement — turning CAD vegetation into tree sprites.
 *
 * Two modes, because CAD draws vegetation two ways and the sample plan uses
 * both:
 *
 * * **`'trees'`** — one sprite per circle-like closed outline. `src/core`
 *   pre-flags outlines at circularity ≥ 0.9 (`PlanItem.isCircleLike`); anything
 *   below that is re-tested here at `symbols.minCircularity`, because a lot of
 *   CAD vegetation is a hand-drawn wobbly crown rather than a true circle. The
 *   sample has 292 exact circles *and* 798 blobs in the 0.6–0.8 band — the
 *   blobs are trees too, and used to render as nothing at all.
 * * **`'forest'`** — the tree *belts*. Those are not overlapping circles: they
 *   are 17 merged `#436426` polygons on `skica hatchi`, up to 960 × 685 pt, and
 *   painting them normally gives the flat translucent bands the reference
 *   replaces with canopy clusters. So the polygon is skipped, its interior is
 *   washed with the shadow colour (the forest floor), and sprites are scattered
 *   across it with Poisson-disk sampling.
 *
 * Everything stochastic is seeded from `symbols.seed` mixed with a stable
 * stream id — the item's stream index in `'trees'`, the `(polygon, sample)`
 * pair in `'forest'` — so a tree keeps its variant, rotation, size and wobble
 * across pans, zooms, tile boundaries and re-exports.
 *
 * Shadows are drawn in a separate pass *before* any canopy, so a tree in a
 * cluster never has a neighbour's shadow painted across its crown; canopies are
 * then painted back-to-front (increasing y) so overlapping crowns layer the way
 * a top-down photograph does.
 */

import { detectCircle, replayPath } from '../core/path';
import { PathCmd, type PathData, type PlanItem, type SymbolStyle, type TreeSprite } from '../types';
import { createCanvas, get2d, type Ctx2D } from './canvas';
import { sameColor } from './color';
import { hashInts, mulberry32, rngFor, signed } from './rng';

/** Hard ceiling on scattered trees per polygon — a silly density must not hang the tab. */
const MAX_FOREST_PER_POLYGON = 12000;
/** …and across the whole layer. */
const MAX_FOREST_PER_LAYER = 40000;
/** Bridson candidate attempts per active point. */
const POISSON_TRIES = 12;

export interface SymbolPlacement {
  /**
   * RNG stream id — `'trees'` uses the source item index (which is also what
   * the renderer skips), `'forest'` a `(polygon, sample)` hash. Either way it is
   * stable for the life of the document.
   */
  index: number;
  cx: number;
  cy: number;
  /** Canopy radius, page pt. */
  r: number;
}

export interface SymbolPlan {
  /** Sorted back-to-front (increasing y). */
  placements: SymbolPlacement[];
  /** Item indexes the sprites replace. */
  skip: Set<number>;
  /** Largest radius in the plan — sizes the sprite bitmaps. */
  maxRadius: number;
  /** `'forest'`: the polygons the scatter replaced, for the floor wash. */
  floors: ForestFloor[];
}

/** One replaced polygon: painted as the forest floor under its canopies. */
export interface ForestFloor {
  path: PathData;
  /** The item's own fill rule, so the wash covers exactly what it covered. */
  rule: CanvasFillRule;
}

export const EMPTY_SYMBOL_PLAN: SymbolPlan = {
  placements: [],
  skip: new Set(),
  maxRadius: 0,
  floors: [],
};

/* ------------------------------------------------------------------ */
/* Planning                                                            */
/* ------------------------------------------------------------------ */

function colorMatches(item: PlanItem, symbols: SymbolStyle): boolean {
  const filter = symbols.colorFilter;
  if (!filter || filter.length === 0) return true;
  return filter.some((c) => sameColor(item.fillColor, c) || sameColor(item.strokeColor, c));
}

/** Which circles on this layer does the style claim? */
function planTrees(items: readonly PlanItem[], symbols: SymbolStyle): SymbolPlan {
  const placements: SymbolPlacement[] = [];
  const skip = new Set<number>();
  let maxRadius = 0;
  // Below 0.9 the core's own flag is too strict, so unflagged outlines get a
  // second look. `detectCircle` bails on subpath count / bbox / aspect long
  // before it flattens anything, which is what keeps this affordable on the
  // 43,958-item hatch layer.
  const rescan = symbols.minCircularity < 0.9;
  const minAspect = Math.max(0.3, symbols.minCircularity * 0.55);

  for (const item of items) {
    let circle = item.isCircleLike ? item.circle : null;
    if (!circle && rescan && item.kind !== 'text' && item.kind !== 'image') {
      circle = detectCircle(item.path, {
        minCircularity: symbols.minCircularity,
        minAspect,
        minRadius: symbols.minRadius,
        maxRadius: symbols.maxRadius,
      });
    }
    if (!circle) continue;
    if (circle.r < symbols.minRadius || circle.r > symbols.maxRadius) continue;
    if (!colorMatches(item, symbols)) continue;
    placements.push({ index: item.index, cx: circle.cx, cy: circle.cy, r: circle.r });
    skip.add(item.index);
    if (circle.r > maxRadius) maxRadius = circle.r;
  }
  placements.sort((a, b) => a.cy - b.cy);
  return { placements, skip, maxRadius, floors: [] };
}

/** Scatter sprites through this layer's closed fill polygons. */
function planForest(items: readonly PlanItem[], symbols: SymbolStyle): SymbolPlan {
  const placements: SymbolPlacement[] = [];
  const skip = new Set<number>();
  const floors: ForestFloor[] = [];

  const rMin = Math.max(0.1, Math.min(symbols.minRadius, symbols.maxRadius));
  const rMax = Math.max(rMin, symbols.maxRadius);
  const meanR = (rMin + rMax) / 2;
  // `density` reads "how closed is the canopy": 1 puts crowns just touching,
  // 1.5 overlaps them by a third.
  const spacing = Math.max(0.5, (meanR * 2) / Math.max(0.15, symbols.density));
  let maxRadius = 0;
  let budget = MAX_FOREST_PER_LAYER;

  for (const item of items) {
    if (budget <= 0) break;
    if (item.kind !== 'fill' && item.kind !== 'fillstroke') continue;
    // Circles are individual trees, not stands — `'trees'` mode's business.
    if (item.isCircleLike) continue;
    if (!colorMatches(item, symbols)) continue;

    const rings = pathRings(item.path);
    if (rings.length === 0) continue;
    if (ringsArea(rings) < symbols.minArea) continue;

    const points = poissonInRings(
      rings,
      item.fillRule,
      spacing,
      hashInts(symbols.seed, item.index, 0x0f0e57),
      Math.min(budget, MAX_FOREST_PER_POLYGON),
    );
    if (points.length === 0) continue;

    skip.add(item.index);
    floors.push({ path: item.path, rule: item.fillRule });
    budget -= points.length;

    for (let k = 0; k < points.length; k++) {
      const id = hashInts(item.index, k);
      const rnd = mulberry32(hashInts(id, 0x5eed));
      // Bias towards the smaller end so a stand reads as many crowns with the
      // odd big one, not as a field of identical discs.
      const r = rMin + (rMax - rMin) * Math.pow(rnd(), 1.35);
      placements.push({ index: id, cx: points[k * 2] as number, cy: points[k * 2 + 1] as number, r });
      if (r > maxRadius) maxRadius = r;
    }
  }

  placements.sort((a, b) => a.cy - b.cy);
  return { placements, skip, maxRadius, floors };
}

export function planSymbols(items: readonly PlanItem[], symbols: SymbolStyle): SymbolPlan {
  if (symbols.mode === 'trees') return planTrees(items, symbols);
  if (symbols.mode === 'forest') return planForest(items, symbols);
  return EMPTY_SYMBOL_PLAN;
}

/* ------------------------------------------------------------------ */
/* Polygon geometry                                                    */
/* ------------------------------------------------------------------ */

/** Bezier flattening steps for polygon rings — the belts are already dense polylines. */
const RING_STEPS = 6;

/**
 * Flatten `PathData` into one `Float64Array` of `[x, y, …]` **per subpath**.
 *
 * `core/path#flattenPath` concatenates every subpath into a single array, which
 * loses the ring boundaries an even-odd interior test needs (a polygon with a
 * hole would otherwise read as one self-crossing ring).
 */
export function pathRings(data: PathData): Float64Array[] {
  const rings: Float64Array[] = [];
  let cur: number[] = [];
  let cx = 0;
  let cy = 0;

  const flush = (): void => {
    if (cur.length >= 6) rings.push(Float64Array.from(cur));
    cur = [];
  };
  const push = (x: number, y: number): void => {
    cur.push(x, y);
    cx = x;
    cy = y;
  };
  const cubic = (x1: number, y1: number, x2: number, y2: number, x: number, y: number): void => {
    const x0 = cx;
    const y0 = cy;
    for (let s = 1; s <= RING_STEPS; s++) {
      const t = s / RING_STEPS;
      const u = 1 - t;
      const a = u * u * u;
      const b = 3 * u * u * t;
      const c = 3 * u * t * t;
      const d = t * t * t;
      cur.push(a * x0 + b * x1 + c * x2 + d * x, a * y0 + b * y1 + c * y2 + d * y);
    }
    cx = x;
    cy = y;
  };

  for (let i = 0, n = data.length; i < n; ) {
    switch (data[i++]) {
      case PathCmd.MoveTo:
        flush();
        push(data[i++] as number, data[i++] as number);
        break;
      case PathCmd.LineTo:
        push(data[i++] as number, data[i++] as number);
        break;
      case PathCmd.CurveTo:
        cubic(
          data[i++] as number,
          data[i++] as number,
          data[i++] as number,
          data[i++] as number,
          data[i++] as number,
          data[i++] as number,
        );
        break;
      case PathCmd.QuadTo: {
        const qx = data[i++] as number;
        const qy = data[i++] as number;
        const x = data[i++] as number;
        const y = data[i++] as number;
        // Degree-elevate to a cubic so there is one flattener, not two.
        cubic(cx + (2 / 3) * (qx - cx), cy + (2 / 3) * (qy - cy), x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), x, y);
        break;
      }
      case PathCmd.Close:
        flush();
        break;
      default:
        i = n;
        break;
    }
  }
  flush();
  return rings;
}

/** Total absolute area of a ring set (shoelace). */
export function ringsArea(rings: readonly Float64Array[]): number {
  let total = 0;
  for (const ring of rings) {
    const n = ring.length >> 1;
    let a = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      a += (ring[j * 2] as number) * (ring[i * 2 + 1] as number) - (ring[i * 2] as number) * (ring[j * 2 + 1] as number);
    }
    total += Math.abs(a) / 2;
  }
  return total;
}

/**
 * Polygon interior mask, rasterised once per polygon.
 *
 * The belts run to 10,124 points. Testing 12 Poisson candidates per accepted
 * tree against every edge would be hundreds of millions of segment crossings —
 * a scanline fill into a coarse bitmap costs one pass over the edges and turns
 * every later test into an array lookup.
 *
 * The fill rule is the item's own, so the trees land exactly where the polygon
 * would have painted: a hole wound the same way as its outer ring is solid
 * under `nonzero` and empty under `evenodd`, and scattering trees into a
 * courtyard the CAD file left open would be very obvious.
 */
interface CoverageMask {
  x0: number;
  y0: number;
  cell: number;
  w: number;
  h: number;
  bits: Uint8Array;
}

function rasterizeRings(
  rings: readonly Float64Array[],
  rule: CanvasFillRule,
  cell: number,
): CoverageMask | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i += 2) {
      const x = ring[i] as number;
      const y = ring[i + 1] as number;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (!Number.isFinite(x0) || x1 <= x0 || y1 <= y0) return null;

  const w = Math.max(1, Math.ceil((x1 - x0) / cell));
  const h = Math.max(1, Math.ceil((y1 - y0) / cell));
  if (w * h > 8_000_000) return null;
  const bits = new Uint8Array(w * h);
  const evenOdd = rule === 'evenodd';
  // Crossings for one scanline: x, and the edge's y direction for the winding
  // count. Kept as one flat array and sorted through an index list so the hot
  // loop allocates nothing per row.
  const xs: number[] = [];
  const dirs: number[] = [];
  const order: number[] = [];

  for (let j = 0; j < h; j++) {
    const y = y0 + (j + 0.5) * cell;
    xs.length = 0;
    dirs.length = 0;
    for (const ring of rings) {
      const n = ring.length >> 1;
      for (let i = 0, k = n - 1; i < n; k = i++) {
        const ya = ring[k * 2 + 1] as number;
        const yb = ring[i * 2 + 1] as number;
        if (ya === yb) continue;
        // Half-open in y so a vertex shared by two edges counts once.
        if (y < Math.min(ya, yb) || y >= Math.max(ya, yb)) continue;
        const xa = ring[k * 2] as number;
        const xb = ring[i * 2] as number;
        xs.push(xa + ((y - ya) / (yb - ya)) * (xb - xa));
        dirs.push(yb > ya ? 1 : -1);
      }
    }
    if (xs.length < 2) continue;
    order.length = xs.length;
    for (let i = 0; i < xs.length; i++) order[i] = i;
    order.sort((a, b) => (xs[a] as number) - (xs[b] as number));

    const row = j * w;
    let winding = 0;
    for (let s = 0; s + 1 < order.length; s++) {
      winding += dirs[order[s] as number] as number;
      const inside = evenOdd ? (s & 1) === 0 : winding !== 0;
      if (!inside) continue;
      const from = Math.max(0, Math.ceil(((xs[order[s] as number] as number) - x0) / cell - 0.5));
      const to = Math.min(w - 1, Math.floor(((xs[order[s + 1] as number] as number) - x0) / cell - 0.5));
      for (let i = from; i <= to; i++) bits[row + i] = 1;
    }
  }
  return { x0, y0, cell, w, h, bits };
}

function maskHas(mask: CoverageMask, x: number, y: number): boolean {
  const i = Math.floor((x - mask.x0) / mask.cell);
  if (i < 0 || i >= mask.w) return false;
  const j = Math.floor((y - mask.y0) / mask.cell);
  if (j < 0 || j >= mask.h) return false;
  return mask.bits[j * mask.w + i] === 1;
}

/**
 * Bridson Poisson-disk sampling restricted to a polygon interior.
 *
 * Blue noise rather than a jittered grid: a grid leaves visible rows once the
 * crowns overlap, and pure dart-throwing clumps. Returns a flat `[x, y, …]`.
 */
export function poissonInRings(
  rings: readonly Float64Array[],
  rule: CanvasFillRule,
  spacing: number,
  seed: number,
  limit: number,
): Float64Array {
  // Three mask cells across a spacing keeps the belt edges honest without
  // paying for a fine raster on a 960 × 685 pt polygon.
  const mask = rasterizeRings(rings, rule, Math.max(0.35, spacing / 3));
  if (!mask) return new Float64Array(0);

  const rnd = mulberry32(seed >>> 0);
  const cell = spacing / Math.SQRT2;
  const gw = Math.max(1, Math.ceil((mask.w * mask.cell) / cell));
  const gh = Math.max(1, Math.ceil((mask.h * mask.cell) / cell));
  if (gw * gh > 16_000_000) return new Float64Array(0);
  const grid = new Int32Array(gw * gh).fill(-1);

  const px: number[] = [];
  const py: number[] = [];
  const active: number[] = [];

  const gridIndex = (x: number, y: number): number => {
    const i = Math.min(gw - 1, Math.max(0, Math.floor((x - mask.x0) / cell)));
    const j = Math.min(gh - 1, Math.max(0, Math.floor((y - mask.y0) / cell)));
    return j * gw + i;
  };

  const fits = (x: number, y: number): boolean => {
    if (!maskHas(mask, x, y)) return false;
    const ci = Math.floor((x - mask.x0) / cell);
    const cj = Math.floor((y - mask.y0) / cell);
    const s2 = spacing * spacing;
    for (let j = Math.max(0, cj - 2); j <= Math.min(gh - 1, cj + 2); j++) {
      for (let i = Math.max(0, ci - 2); i <= Math.min(gw - 1, ci + 2); i++) {
        const p = grid[j * gw + i] as number;
        if (p < 0) continue;
        const dx = (px[p] as number) - x;
        const dy = (py[p] as number) - y;
        if (dx * dx + dy * dy < s2) return false;
      }
    }
    return true;
  };

  const emit = (x: number, y: number): void => {
    const id = px.length;
    px.push(x);
    py.push(y);
    grid[gridIndex(x, y)] = id;
    active.push(id);
  };

  // Seed point: reject-sample the bbox, then fall back to the first set cell so
  // a thin winding belt still gets going.
  let seeded = false;
  for (let t = 0; t < 256 && !seeded; t++) {
    const x = mask.x0 + rnd() * mask.w * mask.cell;
    const y = mask.y0 + rnd() * mask.h * mask.cell;
    if (maskHas(mask, x, y)) {
      emit(x, y);
      seeded = true;
    }
  }
  if (!seeded) {
    for (let i = 0; i < mask.bits.length; i++) {
      if (mask.bits[i] !== 1) continue;
      emit(
        mask.x0 + ((i % mask.w) + 0.5) * mask.cell,
        mask.y0 + (Math.floor(i / mask.w) + 0.5) * mask.cell,
      );
      seeded = true;
      break;
    }
  }
  if (!seeded) return new Float64Array(0);

  while (active.length > 0 && px.length < limit) {
    const slot = Math.floor(rnd() * active.length);
    const parent = active[slot] as number;
    let placed = false;
    for (let t = 0; t < POISSON_TRIES; t++) {
      const a = rnd() * Math.PI * 2;
      const d = spacing * (1 + rnd());
      const x = (px[parent] as number) + Math.cos(a) * d;
      const y = (py[parent] as number) + Math.sin(a) * d;
      if (!fits(x, y)) continue;
      emit(x, y);
      placed = true;
      break;
    }
    if (!placed) {
      active[slot] = active[active.length - 1] as number;
      active.pop();
    }
  }

  const out = new Float64Array(px.length * 2);
  for (let i = 0; i < px.length; i++) {
    out[i * 2] = px[i] as number;
    out[i * 2 + 1] = py[i] as number;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Drawing                                                             */
/* ------------------------------------------------------------------ */

/**
 * Canopy-radius bands the sprite bitmap size is quantised onto, page pt.
 *
 * A sprite set is cached by `(set, seed, size, count)`, and synthesising one is
 * the single most expensive thing the asset worker does — 14 variants at 512²,
 * canopy plus shadow, is 29 MB of pixels. The Moody preset asks for crowns from
 * *two* places: `vegetacija` plants individual trees at an effective radius of
 * 39 pt (`plan.maxRadius` 25.3 × scale 1.2 × 1.3 for jitter) and the
 * `sh-forest` rule scatters a stand at 29 pt. Only 1.38× apart — but that
 * straddles a rung of the power-of-two ladder often enough to ask for two
 * different bitmap sizes at four of nine sampled zoom levels, which is why a
 * new zoom bucket could queue **two** synthesis jobs and the quiet
 * exact-resolution repaint behind a wheel gesture arrived half a second to a
 * second later rather than 25 ms later.
 *
 * Snapping the radius to a 4× ladder first puts both in the same band at every
 * zoom level. That is half the fix: the *sizes* now always agree. The other
 * half is in the preset, which gives `sh-forest` the same `symbols.seed` as
 * `vegetacija` — without it the two are separate cache entries whatever their
 * size. Together they collapse to one job, one bitmap set, and the two cannot
 * evict each other because there is only one of them.
 *
 * The cost is that a preset whose canopies sit just under a band edge gets a
 * sprite up to twice the resolution it needs — a memory trade, not a quality
 * one, and the 512² cap still bounds it.
 */
const SPRITE_RADIUS_BANDS_PT = [16, 64, 256] as const;

/** Power-of-two sprite bitmap size that keeps the biggest canopy crisp. */
export function spriteSizeFor(plan: SymbolPlan, symbols: SymbolStyle, pxPerPt: number): number {
  const radiusPt = plan.maxRadius * symbols.scale * (1 + symbols.scaleJitter);
  const band =
    SPRITE_RADIUS_BANDS_PT.find((edge) => radiusPt <= edge) ??
    SPRITE_RADIUS_BANDS_PT[SPRITE_RADIUS_BANDS_PT.length - 1];
  const wanted = (band as number) * 2 * pxPerPt * 1.15;
  const pow2 = 1 << Math.max(5, Math.round(Math.log2(Math.max(32, wanted))));
  return Math.min(512, pow2);
}

/** Per-placement randomisation. Pure function of `(seed, index)`. */
interface Jitter {
  variant: number;
  rotation: number;
  radius: number;
  x: number;
  y: number;
}

function jitterFor(p: SymbolPlacement, symbols: SymbolStyle, variants: number): Jitter {
  const rnd = rngFor(symbols.seed, p.index);
  const variant = Math.min(variants - 1, Math.floor(rnd() * variants));
  const rotation = rnd() * Math.PI * 2 * Math.min(1, Math.max(0, symbols.rotationJitter));
  const scaleJitter = 1 + signed(rnd()) * Math.max(0, symbols.scaleJitter);
  const wobble = p.r * Math.max(0, symbols.positionJitter);
  const x = p.cx + signed(rnd()) * wobble;
  const y = p.cy + signed(rnd()) * wobble;
  return {
    variant,
    rotation,
    radius: Math.max(0.01, p.r * symbols.scale * scaleJitter),
    x,
    y,
  };
}

/* ------------------------------------------------------------------ */
/* Resample warm-up                                                    */
/* ------------------------------------------------------------------ */

/**
 * Side of the throwaway canvas {@link warmSpriteResampling} blits into. Only
 * the destination *size* of each blit matters, not where it lands, so this is
 * as small as it can be while still being a canvas the browser accelerates.
 */
const WARM_SCRATCH_PX = 64;

/**
 * Sprite draws already warmed: bitmap set -> placement plan -> the style
 * fields that decide a draw's destination size. A `WeakMap` on both object
 * keys, so a set or a plan that falls out of its cache takes its entry with it.
 */
const warmedDraws = new WeakMap<readonly TreeSprite[], WeakMap<SymbolPlan, Set<string>>>();

/** Everything outside `plan` that moves a placement's destination size. */
function warmKey(symbols: SymbolStyle): string {
  return `${symbols.scale}|${symbols.seed}|${symbols.scaleJitter}|${symbols.shadow.blur}`;
}

/**
 * Replay every sprite blit this plan will make, once, into a throwaway canvas.
 *
 * Chromium caches the resampled copy of a bitmap **per destination size**, and
 * the pass that has to *build* an entry rasterises a few units per channel
 * differently from every pass that then reuses it. A canopy is a 512² bitmap
 * drawn 30 px across, so every one of the thousands of placements here is a
 * distinct, hard minification and a distinct cache entry.
 *
 * Nobody notices while panning. It mattered at export, because the first PNG a
 * user saves is normally also the first thing that ever drew those sprites at
 * that resolution: the file they downloaded then matched no later export of the
 * same untouched project — `npm run test:history`'s `control:` assertion (two
 * exports of one state are bit-identical) failed on exactly this, tree canopies
 * only, max channel delta 28.
 *
 * The warm-up has to replay the *real* sizes. Blitting each bitmap down a
 * halving ladder instead only builds the entries near full size and left the
 * deep minification the canopies actually use just as cold (measured: delta 28
 * -> 23); a small warm-up tile of the page reaches only the placements inside
 * it (28 -> 19). Replaying every placement takes it to zero.
 *
 * It is not extra work so much as work moved: the resamples happen once either
 * way, and doing them into a 64² scratch canvas skips the fill the real pass
 * would have paid for them. The memo keeps it to once per set + plan + style,
 * i.e. the same rhythm as synthesising the sprites in the first place. Rotation
 * is deliberately left out — it does not enter the cache key, and the measured
 * result is bit-identical without it.
 *
 * Only full-quality passes ask for it (`options.warm`). A preview frame may be
 * showing 5% of the plan, and warming all 11k placements for it would be work
 * the frame does not need — the drift is invisible on screen, and every path
 * that produces a *file* runs at full quality.
 */
function warmSpriteResampling(
  plan: SymbolPlan,
  symbols: SymbolStyle,
  sprites: readonly TreeSprite[],
): void {
  let byPlan = warmedDraws.get(sprites);
  if (!byPlan) {
    byPlan = new WeakMap();
    warmedDraws.set(sprites, byPlan);
  }
  let done = byPlan.get(plan);
  if (!done) {
    done = new Set();
    byPlan.set(plan, done);
  }
  const key = warmKey(symbols);
  if (done.has(key)) return;
  done.add(key);

  const ctx = get2d(createCanvas(WARM_SCRATCH_PX, WARM_SCRATCH_PX));
  const shadow = symbols.shadow;
  for (const p of plan.placements) {
    const j = jitterFor(p, symbols, sprites.length);
    const sprite = sprites[j.variant] as TreeSprite;
    const size = (j.radius * sprite.canopy.width) / sprite.radius;
    ctx.drawImage(sprite.canopy, 0, 0, size, size);
    const spread = 1 + Math.min(1.5, shadow.blur / Math.max(1, p.r));
    ctx.drawImage(sprite.shadow, 0, 0, size * spread, size * spread);
  }
  // The blits are queued, not run. Reading a pixel back makes the context
  // execute them, which is what actually fills the cache.
  try {
    ctx.getImageData(0, 0, 1, 1);
  } catch {
    /* readback unavailable — the blits are queued and will still run */
  }
}

/**
 * Draw the sprites. `ctx` must already be in **page-pt space** (the renderer's
 * viewport transform applied), exactly like the vector painter.
 */
export function drawSymbols(
  ctx: Ctx2D,
  plan: SymbolPlan,
  symbols: SymbolStyle,
  sprites: readonly TreeSprite[],
  options: { drawShadows: boolean; warm?: boolean },
): void {
  const shadow = symbols.shadow;
  if (options.warm && plan.placements.length > 0 && sprites.length > 0) {
    warmSpriteResampling(plan, symbols, sprites);
  }

  // Forest floor: the polygon the sprites replace, washed in the shadow colour
  // so the gaps between crowns read as shaded ground rather than open meadow.
  if (plan.floors.length > 0 && symbols.floorOpacity > 0) {
    ctx.save();
    ctx.globalAlpha = Math.min(1, symbols.floorOpacity);
    ctx.fillStyle = shadow.color;
    for (const floor of plan.floors) {
      ctx.beginPath();
      replayPath(floor.path, ctx);
      ctx.fill(floor.rule);
    }
    ctx.restore();
  }

  if (plan.placements.length === 0 || sprites.length === 0) return;

  if (options.drawShadows && shadow.enabled && shadow.opacity > 0) {
    ctx.save();
    ctx.globalAlpha = Math.min(1, shadow.opacity);
    for (const p of plan.placements) {
      const j = jitterFor(p, symbols, sprites.length);
      const sprite = sprites[j.variant] as TreeSprite;
      // A larger `blur` reads as a bigger, softer blob: the sprite's shadow is
      // already a gaussian-ish falloff, so growing it is the cheap equivalent
      // of blurring thousands of sprites individually.
      const spread = 1 + Math.min(1.5, shadow.blur / Math.max(1, p.r));
      const size = (j.radius * 2 * spread * sprite.canopy.width) / (sprite.radius * 2);
      ctx.drawImage(
        sprite.shadow,
        j.x + shadow.offsetX - size / 2,
        j.y + shadow.offsetY - size / 2,
        size,
        size,
      );
    }
    ctx.restore();
  }

  ctx.save();
  for (const p of plan.placements) {
    const j = jitterFor(p, symbols, sprites.length);
    const sprite = sprites[j.variant] as TreeSprite;
    const size = (j.radius * sprite.canopy.width) / sprite.radius;
    ctx.save();
    ctx.translate(j.x, j.y);
    if (j.rotation !== 0) ctx.rotate(j.rotation);
    ctx.drawImage(sprite.canopy, -size / 2, -size / 2, size, size);
    ctx.restore();
  }
  ctx.restore();
}
