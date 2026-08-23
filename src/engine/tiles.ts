/**
 * Tile planning for outputs larger than a single canvas can hold.
 *
 * 200 dpi of the sample page is 9361 × 6622 px — past Chrome's per-canvas
 * limits once per-layer buffers, masks and blur scratch are added on top. The
 * page is therefore cut into tiles, each rendered into a canvas of at most
 * `maxTile` on a side.
 *
 * Every tile carries a **padding margin** on all four sides. Effects are
 * spatial: a drop shadow or a feather reads pixels from outside the tile's own
 * rectangle, and a tree sprite straddles the cut. Rendering the padded region
 * and then discarding it means the stitched result is identical to what a
 * single enormous canvas would have produced — no seams.
 */

export interface Tile {
  /** Pixel origin of the tile's *content* within the full output. */
  ox: number;
  oy: number;
  /** Content size in px (excludes padding). */
  w: number;
  h: number;
  /** Padding on every side, in px. The tile canvas is `w + 2*pad` × `h + 2*pad`. */
  pad: number;
  col: number;
  row: number;
}

export interface TilePlan {
  tiles: Tile[];
  cols: number;
  rows: number;
  /** Full output size in px. */
  width: number;
  height: number;
  /** Largest tile canvas this plan will allocate. */
  maxCanvas: number;
}

export function planTiles(
  width: number,
  height: number,
  maxTile: number,
  padPx: number,
): TilePlan {
  const pad = Math.max(0, Math.round(padPx));
  // Keep the padded canvas inside `maxTile`; never let the content go to zero.
  const step = Math.max(64, maxTile - pad * 2);
  const cols = Math.max(1, Math.ceil(width / step));
  const rows = Math.max(1, Math.ceil(height / step));
  const tiles: Tile[] = [];
  let maxCanvas = 0;
  for (let row = 0; row < rows; row++) {
    const oy = row * step;
    const h = Math.min(step, height - oy);
    for (let col = 0; col < cols; col++) {
      const ox = col * step;
      const w = Math.min(step, width - ox);
      tiles.push({ ox, oy, w, h, pad, col, row });
      maxCanvas = Math.max(maxCanvas, w + pad * 2, h + pad * 2);
    }
  }
  return { tiles, cols, rows, width, height, maxCanvas };
}

/**
 * Horizontal strip plan used by the streaming PNG encoder: full-width bands,
 * each cut into column tiles. Bands are encoded and thrown away one at a time,
 * so a 9361 × 6622 export never allocates a full-size canvas.
 */
export interface BandPlan {
  bands: { oy: number; h: number; tiles: Tile[] }[];
  width: number;
  height: number;
  bandHeight: number;
}

/**
 * Pixel budget for one band buffer, chosen so the effect padding stays a small
 * share of what is rendered.
 *
 * Every band is rendered `padPx` taller on each side and then cropped, so a
 * short band pays that margin twice over a small amount of content: at 200 dpi
 * of the sample page (9361 px wide, padPx 306) the old flat 12 Mpx budget gave
 * 1281-row bands — 48% of every rendered tile was margin, and the six bands
 * covered 109 Mpx for 62 Mpx of output. Targeting `10 × padPx` rows puts the
 * margin under 20%. The ceiling is what actually bounds memory: the band is a
 * plain `Uint8ClampedArray`, and 30 Mpx of it is 120 MB — still smaller than
 * the tile canvases and per-pass buffers rendered alongside it.
 */
export function bandBudgetPx(width: number, padPx: number): number {
  const wanted = Math.max(1, width) * Math.max(0, padPx) * 10;
  return Math.max(12_000_000, Math.min(30_000_000, wanted));
}

export function planBands(
  width: number,
  height: number,
  maxTile: number,
  padPx: number,
  /** Target pixels per band buffer — see {@link bandBudgetPx}. */
  budgetPx = 12_000_000,
): BandPlan {
  const pad = Math.max(0, Math.round(padPx));
  const step = Math.max(64, maxTile - pad * 2);
  const bandHeight = Math.max(64, Math.min(step, Math.floor(budgetPx / Math.max(1, width))));
  const cols = Math.max(1, Math.ceil(width / step));
  const bands: BandPlan['bands'] = [];
  for (let oy = 0, row = 0; oy < height; oy += bandHeight, row++) {
    const h = Math.min(bandHeight, height - oy);
    const tiles: Tile[] = [];
    for (let col = 0; col < cols; col++) {
      const ox = col * step;
      tiles.push({ ox, oy, w: Math.min(step, width - ox), h, pad, col, row });
    }
    bands.push({ oy, h, tiles });
  }
  return { bands, width, height, bandHeight };
}
