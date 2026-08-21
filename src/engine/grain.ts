/**
 * Seamless mid-grey noise tiles for the `grain` effect.
 *
 * Grey (128) is the identity for the `overlay` blend, so a tile of mid-grey
 * noise perturbs the layer symmetrically without shifting its average
 * brightness. Tiles are cached per `(cell, seed)` — regenerating a 256² tile per
 * layer per export tile would dominate the frame.
 */

import { type AnyCanvas, type Ctx2D, createCanvas, get2d } from './canvas';
import { hashInts } from './rng';
import { valueNoise2D } from './noise';

const TILE = 256;
const cache = new Map<string, AnyCanvas>();

/**
 * A repeat pattern of noise whose lattice cell is `cellPx` device pixels.
 * `cellPx <= 1` gives per-pixel film grain; larger values give a coarser mottle.
 */
export function noisePattern(ctx: Ctx2D, cellPx: number, seed: number): CanvasPattern | null {
  const cell = Math.max(1, Math.min(64, Math.round(cellPx)));
  const key = `${cell}|${seed >>> 0}`;
  let tile = cache.get(key);
  if (!tile) {
    tile = buildTile(cell, seed);
    cache.set(key, tile);
  }
  return ctx.createPattern(tile, 'repeat');
}

export function clearGrainCache(): void {
  cache.clear();
}

function buildTile(cell: number, seed: number): AnyCanvas {
  const data = new Uint8ClampedArray(TILE * TILE * 4);
  const period = Math.max(1, Math.round(TILE / cell));
  const k = period / TILE;
  let p = 0;
  for (let y = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++) {
      // Per-pixel hash for cell === 1 (true film grain), interpolated value
      // noise above it — both wrap on the tile, so the pattern is seamless.
      const n =
        cell <= 1
          ? hashInts(x, y, seed) / 4294967296
          : valueNoise2D(x * k, y * k, period, seed);
      // Push contrast a little; raw value noise is very flat.
      const v = Math.round(128 + (n - 0.5) * 255);
      data[p] = v;
      data[p + 1] = v;
      data[p + 2] = v;
      data[p + 3] = 255;
      p += 4;
    }
  }
  const canvas = createCanvas(TILE, TILE);
  get2d(canvas).putImageData(new ImageData(data, TILE, TILE), 0, 0);
  return canvas;
}
