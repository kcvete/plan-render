/**
 * Symbol replacement — turning CAD circles into tree sprites.
 *
 * `src/core` already flags near-circular closed subpaths (`isCircleLike` /
 * `circle`). This module decides which of those a style claims, and draws a
 * sprite in place of each. The original item is *not* painted (the renderer is
 * handed the skip set), otherwise the sprite would sit on a hard green disc.
 *
 * Everything stochastic is seeded from `symbols.seed` mixed with the item's
 * stream index, so a tree keeps its variant, rotation, size and wobble across
 * pans, zooms, tile boundaries and re-exports.
 *
 * Shadows are drawn in a separate pass *before* any canopy, so a tree in a
 * cluster never has a neighbour's shadow painted across its crown.
 */

import type { PlanItem, SymbolStyle, TreeSprite } from '../types';
import type { Ctx2D } from './canvas';
import { sameColor } from './color';
import { rngFor, signed } from './rng';

export interface SymbolPlacement {
  /** Source item index — the RNG stream id, and what the renderer skips. */
  index: number;
  cx: number;
  cy: number;
  /** Detected canopy radius, page pt. */
  r: number;
}

export interface SymbolPlan {
  placements: SymbolPlacement[];
  /** Item indexes the sprites replace. */
  skip: Set<number>;
  /** Largest radius in the plan — sizes the sprite bitmaps. */
  maxRadius: number;
}

export const EMPTY_SYMBOL_PLAN: SymbolPlan = {
  placements: [],
  skip: new Set(),
  maxRadius: 0,
};

/** Which circles on this layer does the style claim? */
export function planSymbols(items: readonly PlanItem[], symbols: SymbolStyle): SymbolPlan {
  if (symbols.mode !== 'trees') return EMPTY_SYMBOL_PLAN;
  const placements: SymbolPlacement[] = [];
  const skip = new Set<number>();
  let maxRadius = 0;
  for (const item of items) {
    const circle = item.circle;
    if (!item.isCircleLike || !circle) continue;
    if (circle.r < symbols.minRadius || circle.r > symbols.maxRadius) continue;
    if (symbols.colorFilter && symbols.colorFilter.length > 0) {
      const match = symbols.colorFilter.some(
        (c) => sameColor(item.fillColor, c) || sameColor(item.strokeColor, c),
      );
      if (!match) continue;
    }
    placements.push({ index: item.index, cx: circle.cx, cy: circle.cy, r: circle.r });
    skip.add(item.index);
    if (circle.r > maxRadius) maxRadius = circle.r;
  }
  return { placements, skip, maxRadius };
}

/** Power-of-two sprite bitmap size that keeps the biggest canopy crisp. */
export function spriteSizeFor(plan: SymbolPlan, symbols: SymbolStyle, pxPerPt: number): number {
  const radiusPt = plan.maxRadius * symbols.scale * (1 + symbols.scaleJitter);
  const wanted = radiusPt * 2 * pxPerPt * 1.15;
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

/**
 * Draw the sprites. `ctx` must already be in **page-pt space** (the renderer's
 * viewport transform applied), exactly like the vector painter.
 */
export function drawSymbols(
  ctx: Ctx2D,
  plan: SymbolPlan,
  symbols: SymbolStyle,
  sprites: readonly TreeSprite[],
  options: { drawShadows: boolean },
): void {
  if (plan.placements.length === 0 || sprites.length === 0) return;
  const shadow = symbols.shadow;

  if (options.drawShadows && shadow.enabled && shadow.opacity > 0) {
    ctx.save();
    ctx.globalAlpha = Math.min(1, shadow.opacity);
    for (const p of plan.placements) {
      const j = jitterFor(p, symbols, sprites.length);
      const sprite = sprites[j.variant];
      // A larger `blur` reads as a bigger, softer blob: the sprite's shadow is
      // already a gaussian-ish falloff, so growing it is the cheap equivalent
      // of blurring 292 sprites individually.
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
    const sprite = sprites[j.variant];
    const size = (j.radius * sprite.canopy.width) / sprite.radius;
    ctx.save();
    ctx.translate(j.x, j.y);
    if (j.rotation !== 0) ctx.rotate(j.rotation);
    ctx.drawImage(sprite.canopy, -size / 2, -size / 2, size, size);
    ctx.restore();
  }
  ctx.restore();
}
