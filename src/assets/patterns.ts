/**
 * Procedural **vector hatch patterns** — the `fill.mode: 'pattern'` half of the
 * styling model.
 *
 * A hatch is not a texture. A texture is a big seamless bitmap that has to be
 * synthesised per resolution and cached in a worker; a hatch is a handful of
 * straight lines that must stay *exactly* the same width and pitch whether you
 * are looking at a 96 dpi preview or a 200 dpi export. So this module ships no
 * pixels at all: it hands the caller a list of {@link HatchTile} *recipes* — a
 * tile size in **page points**, a rotation, and a `draw()` that paints one tile
 * into a context already scaled to page points.
 *
 * ### Why the rotation is not baked into the tile
 *
 * A repeating tile is only seamless if the pattern is periodic on the tile
 * lattice. For a line family at an arbitrary angle that is only true when
 * `tan(angle)` is rational, so rasterising a rotated hatch into a square tile
 * either snaps the angle or shows seams. Both are avoidable: every tile here is
 * drawn **axis-aligned** and the angle is carried by the pattern matrix
 * (`CanvasPattern.setTransform`), which rotates the *lattice* as well as the
 * marks. That is exact for any angle, and a cross-hatch is simply two tiles
 * painted one after the other rather than one tile that has to satisfy two
 * incommensurate periods.
 *
 * ### Anchoring
 *
 * The caller maps tile space onto page points (`scale(widthPt / canvas.width)`)
 * and paints under the page transform, exactly as the texture path does. The
 * hatch is therefore pinned to the page origin: it does not swim when the view
 * pans or zooms, and an export tile lines up with its neighbour.
 *
 * Nothing here touches the network, and `draw()` is deterministic — no
 * `Math.random()`, no seeds needed.
 */

import type { HatchPatternId, PatternStyle } from '../types';

/** Minimum hatch pitch, page pt. Below this a hatch is a solid smear. */
export const MIN_SPACING_PT = 0.4;
/** Minimum mark weight, page pt. */
export const MIN_WEIGHT_PT = 0.05;

export const PATTERN_IDS: readonly HatchPatternId[] = [
  'lines',
  'crosshatch',
  'dots',
  'grid',
  'brick',
  'ansi31',
  'ansi37',
];

export interface PatternInfo {
  label: string;
  /** One line for a tooltip. */
  description: string;
}

export const PATTERN_INFO: Record<HatchPatternId, PatternInfo> = {
  lines: { label: 'Lines', description: 'One parallel line set; tick Cross for a second' },
  crosshatch: { label: 'Cross-hatch', description: 'Two crossing line sets' },
  dots: { label: 'Dots', description: 'Square lattice of dots' },
  grid: { label: 'Grid', description: 'Square grid of thin lines' },
  brick: { label: 'Brick', description: 'Running-bond masonry courses' },
  ansi31: { label: 'ANSI31 (iron)', description: 'CAD standard: 45° lines' },
  ansi37: { label: 'ANSI37 (lead)', description: 'CAD standard: 45°/135° cross-hatch' },
};

/**
 * The canonical look of each family — what the inspector drops in when you pick
 * a pattern from the menu, and what a preset gets by naming an id.
 *
 * The two ANSI entries are the real drawing-standard proportions scaled to page
 * points: 45°, and a pitch fine enough to read as a material rather than as a
 * set of individual lines.
 */
export function patternPreset(id: HatchPatternId): PatternStyle {
  const base: PatternStyle = {
    id,
    spacing: 6,
    weight: 0.5,
    angle: 45,
    cross: false,
    crossAngle: 90,
    crossColor: null,
    background: null,
    backgroundOpacity: 1,
  };
  switch (id) {
    case 'lines':
      return base;
    case 'crosshatch':
      return { ...base, spacing: 7, weight: 0.45, cross: true };
    case 'dots':
      return { ...base, spacing: 5, weight: 0.75, angle: 0 };
    case 'grid':
      return { ...base, spacing: 8, weight: 0.4, angle: 0 };
    case 'brick':
      return { ...base, spacing: 5, weight: 0.4, angle: 0 };
    case 'ansi31':
      return { ...base, spacing: 3.2, weight: 0.35, angle: 45 };
    case 'ansi37':
      return { ...base, spacing: 3.2, weight: 0.35, angle: 45, cross: true, crossAngle: 90 };
    default:
      return base;
  }
}

/* ------------------------------------------------------------------ */
/* Tiles                                                               */
/* ------------------------------------------------------------------ */

/**
 * One repeating tile of a hatch.
 *
 * `draw()` receives a context whose transform is already `scale(pxPerPt)`, so it
 * works in page points throughout and the caller decides the raster resolution.
 * Marks that touch a tile edge are drawn on **both** edges, which is what makes
 * the anti-aliased seam continuous once the tile repeats.
 */
export interface HatchTile {
  /** Tile size in page pt, measured before {@link angle} is applied. */
  widthPt: number;
  heightPt: number;
  /** Rotation of the whole tile lattice in page space, degrees. */
  angle: number;
  /** Ink, `#rrggbb`. */
  color: string;
  /** Stable identity of this tile's geometry — a cache key for the raster. */
  key: string;
  draw(ctx: CanvasRenderingContext2D, pxPerPt: number): void;
}

/**
 * The tiles that make up one {@link PatternStyle}, in paint order.
 *
 * @param pattern the hatch definition
 * @param ink     `fill.color` — the ink for every family that does not name its own
 * @param scale   `fill.scale`, multiplying both pitch and weight so a hatch
 *                zooms as a whole (the same knob a texture tile uses)
 * @param rotation `fill.rotation`, added to every family's angle
 */
export function hatchTiles(
  pattern: PatternStyle,
  ink: string,
  scale = 1,
  rotation = 0,
): HatchTile[] {
  const k = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const s = Math.max(MIN_SPACING_PT, (pattern.spacing || 0) * k);
  // A weight at or above the pitch is a solid fill, not a hatch; leave a sliver
  // of ground showing so the fill still reads as a pattern.
  const w = Math.min(s * 0.9, Math.max(MIN_WEIGHT_PT, (pattern.weight || 0) * k));
  const base = (pattern.angle || 0) + rotation;
  const cross = pattern.crossColor || ink;

  switch (pattern.id) {
    case 'dots':
      return [dotTile(s, w, ink, base)];
    case 'grid':
      return [gridTile(s, w, ink, base)];
    case 'brick':
      return [brickTile(s, w, ink, base)];
    case 'crosshatch':
    case 'ansi37':
      return [
        lineTile(s, w, ink, base),
        lineTile(s, w, cross, base + (pattern.crossAngle || 90)),
      ];
    case 'lines':
    case 'ansi31':
    default: {
      const tiles = [lineTile(s, w, ink, base)];
      if (pattern.cross) {
        tiles.push(lineTile(s, w, cross, base + (pattern.crossAngle || 90)));
      }
      return tiles;
    }
  }
}

/** Rounded to keep cache keys from exploding on a slider drag. */
function q(v: number): string {
  return (Math.round(v * 1000) / 1000).toString();
}

/** One parallel line set: a `s × s` tile with a single horizontal rule. */
function lineTile(s: number, w: number, color: string, angle: number): HatchTile {
  return {
    widthPt: s,
    heightPt: s,
    angle,
    color,
    key: `l|${q(s)}|${q(w)}|${color}`,
    draw(ctx, pxPerPt) {
      ctx.strokeStyle = color;
      // Never thinner than one device pixel, or a fine hatch disappears at
      // preview resolution and comes back at export resolution.
      ctx.lineWidth = Math.max(w, 1 / Math.max(pxPerPt, 0.01));
      ctx.lineCap = 'butt';
      ctx.beginPath();
      // Overshoot both ends: the tile is a window onto an infinite family, and
      // a line that stopped at the edge would leave a hairline gap when tiled.
      ctx.moveTo(-s, s / 2);
      ctx.lineTo(s * 2, s / 2);
      ctx.stroke();
    },
  };
}

/** Square grid — one horizontal and one vertical rule, both mid-tile. */
function gridTile(s: number, w: number, color: string, angle: number): HatchTile {
  return {
    widthPt: s,
    heightPt: s,
    angle,
    color,
    key: `g|${q(s)}|${q(w)}|${color}`,
    draw(ctx, pxPerPt) {
      ctx.strokeStyle = color;
      // Never thinner than one device pixel, or a fine hatch disappears at
      // preview resolution and comes back at export resolution.
      ctx.lineWidth = Math.max(w, 1 / Math.max(pxPerPt, 0.01));
      ctx.lineCap = 'butt';
      ctx.beginPath();
      ctx.moveTo(-s, s / 2);
      ctx.lineTo(s * 2, s / 2);
      ctx.moveTo(s / 2, -s);
      ctx.lineTo(s / 2, s * 2);
      ctx.stroke();
    },
  };
}

/** Dot lattice — one filled disc per cell, `weight` is its radius. */
function dotTile(s: number, w: number, color: string, angle: number): HatchTile {
  const r = Math.min(s * 0.45, Math.max(MIN_WEIGHT_PT, w));
  return {
    widthPt: s,
    heightPt: s,
    angle,
    color,
    key: `d|${q(s)}|${q(r)}|${color}`,
    draw(ctx) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(s / 2, s / 2, r, 0, Math.PI * 2);
      ctx.fill();
    },
  };
}

/**
 * Running-bond masonry.
 *
 * `spacing` is the course height, bricks are twice as long as they are tall, and
 * the tile is two courses square so the half-brick offset closes. Every mortar
 * line that lands on an edge is drawn on the opposite edge as well.
 */
function brickTile(s: number, w: number, color: string, angle: number): HatchTile {
  const width = s * 2;
  const height = s * 2;
  return {
    widthPt: width,
    heightPt: height,
    angle,
    color,
    key: `b|${q(s)}|${q(w)}|${color}`,
    draw(ctx, pxPerPt) {
      ctx.strokeStyle = color;
      // Never thinner than one device pixel, or a fine hatch disappears at
      // preview resolution and comes back at export resolution.
      ctx.lineWidth = Math.max(w, 1 / Math.max(pxPerPt, 0.01));
      ctx.lineCap = 'butt';
      ctx.beginPath();
      // Course lines, including both wrapped copies of the y = 0 one.
      for (const y of [0, s, height]) {
        ctx.moveTo(-w, y);
        ctx.lineTo(width + w, y);
      }
      // Lower course: head joints on the tile edges. Upper course: offset by
      // half a brick, which is what makes it running bond rather than stack.
      ctx.moveTo(0, 0);
      ctx.lineTo(0, s);
      ctx.moveTo(width, 0);
      ctx.lineTo(width, s);
      ctx.moveTo(s, s);
      ctx.lineTo(s, height);
      ctx.stroke();
    },
  };
}
