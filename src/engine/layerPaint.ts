/**
 * Painting one layer's geometry.
 *
 * The hot loop of the whole renderer. `skica hatchi` alone is 43,958 items, so
 * the rules here are:
 *
 *  * **No `Path2D` per item.** Item geometry is replayed straight into a shared
 *    batch `Path2D` (`replayPath` walks the flat `Float32Array` directly).
 *  * **Run batching.** Consecutive items that resolve to the same paint are
 *    merged into one `fill()` / `stroke()` call. Paint order inside the layer is
 *    preserved exactly, because a batch only ever merges with the *last* one.
 *    On the sample the 43,642 pink hatch strokes collapse into a single stroke
 *    call, which is what gets that layer under a millisecond-per-thousand.
 *  * **Style resolution is per item but allocation-free** — only a string key.
 */

import { replayPath } from '../core/path';
import { pathEnclosesArea, resolveFillOverride, resolveStrokeMode } from '../core/project';
import {
  CLOSE_TOLERANCE_PT,
  type FillOverride,
  type LayerStyle,
  type PlanItem,
  type TextFontFamily,
} from '../types';
import type { Ctx2D } from './canvas';
import { rgba } from './color';
import { blendToComposite } from './composite';

/** Paint description shared by every item in a batch. */
interface Batch {
  kind: 'fill' | 'stroke';
  key: string;
  path: Path2D;
  /** `#rrggbb` or `null` when a pattern is used. */
  color: string | null;
  alpha: number;
  composite: GlobalCompositeOperation;
  /* fill only */
  rule: CanvasFillRule;
  /* stroke only */
  width: number;
  dash: readonly number[];
  dashPhase: number;
  cap: CanvasLineCap;
  join: CanvasLineJoin;
}

/**
 * One coat of a styled fill.
 *
 * A texture fill is a single `CanvasPattern`; a **hatch** (`fill.mode:
 * 'pattern'`) is up to three coats — an optional solid wash, then one
 * page-anchored pattern per line family. Painting the families as separate
 * coats is what lets a cross-hatch use two arbitrary angles: each family gets
 * its own axis-aligned tile plus a rotation in the pattern matrix, instead of
 * one tile that would have to be periodic under both angles at once.
 *
 * `alpha` multiplies the batch's own alpha, so a 40 % wash under a full-strength
 * hatch is one step at `alpha: 0.4` followed by one at `alpha: 1`.
 */
export interface FillPaintStep {
  /** An `rgba(...)` string or a ready-made pattern. */
  paint: string | CanvasPattern;
  /** 0..1, multiplied into the batch alpha. */
  alpha: number;
}

export interface LayerPaintOptions {
  /** Output px per page pt — sets the hairline width. */
  scale: number;
  /** Item indexes replaced by a symbol sprite; never painted normally. */
  skip?: ReadonlySet<number>;
  /** Pattern to use when `style.fill.mode === 'texture'`. */
  fillPattern?: CanvasPattern | null;
  /**
   * Coats to lay down for a `fill.mode: 'pattern'` hatch, in order. Takes
   * precedence over {@link fillPattern} when present.
   */
  fillPaint?: readonly FillPaintStep[] | null;
  /** Per-item "does this path enclose an area" flags, keyed by item index. */
  closedFlags?: Uint8Array;
  /**
   * The same flags computed with the {@link CLOSE_TOLERANCE_PT} gap tolerance —
   * consulted instead of `closedFlags` when the style sets
   * `fillOverride: 'closed'`. Falls back to `closedFlags` when absent.
   */
  looseClosedFlags?: Uint8Array;
  /** Draw `text` items with the resolved fill colour. Default true. */
  drawText?: boolean;
}

export interface LayerPaintStats {
  items: number;
  batches: number;
  fills: number;
  strokes: number;
}


/**
 * Should this item be filled with the layer's *styled* fill?
 *
 * `fill.mode === 'none'` means "use the PDF's own paint", so only items that
 * already fill get filled. Once a style names a fill, it also applies to
 * source-stroked shapes — the preset in CONTRACTS §4 fills `objekti`, which is
 * 13 stroke-only building outlines — but only when the path actually encloses
 * an area, or the 43k open hatch segments on `skica hatchi` would each be
 * filled with garbage.
 */
function wantsStyledFill(item: PlanItem, closed: boolean, override: FillOverride): boolean {
  if (item.kind === 'fill' || item.kind === 'fillstroke') return true;
  if (item.kind !== 'stroke') return false;
  // `'all'` auto-closes: `ctx.fill()` implicitly closes every open subpath, so
  // an open road-buffer polyline fills as the corridor it outlines.
  if (override === 'all') return true;
  return closed;
}

/** Resolve `stroke.mode`, inferring it from the colour when unset. */
export function strokeUsesSourceColor(style: LayerStyle): boolean {
  return resolveStrokeMode(style.stroke) === 'source';
}

/**
 * The batched geometry of one layer: everything {@link paintLayerItems} builds
 * before it touches the context. `Path2D` objects are context-independent and
 * the build depends only on the items, the style and the hairline width, so
 * the renderer caches these across frames (see `PlanRenderer`).
 */
export interface LayerBatches {
  batches: Batch[];
  texts: PlanItem[];
  /** Whether the fill batches expect `fillPattern` (texture fill). */
  usePattern: boolean;
  items: number;
}

export function paintLayerItems(
  ctx: Ctx2D,
  items: readonly PlanItem[],
  style: LayerStyle,
  options: LayerPaintOptions,
): LayerPaintStats {
  const built = buildLayerBatches(items, style, options);
  return paintLayerBatches(ctx, built, style, options);
}

/** Phase 1 — resolve paint per item and merge runs into `Path2D` batches. */
export function buildLayerBatches(
  items: readonly PlanItem[],
  style: LayerStyle,
  options: Pick<
    LayerPaintOptions,
    'scale' | 'skip' | 'closedFlags' | 'looseClosedFlags' | 'drawText'
  > & {
    fillPattern?: CanvasPattern | null;
    /** Build for a texture fill without having the pattern yet (cached builds). */
    usePattern?: boolean;
  },
): LayerBatches {
  const { scale, skip, fillPattern } = options;
  const fillOverride = resolveFillOverride(style);
  const closedFlags =
    fillOverride === 'closed'
      ? (options.looseClosedFlags ?? options.closedFlags)
      : options.closedFlags;
  const hairline = 1 / scale;
  const fillComposite = blendToComposite(style.fill.blend);
  const strokeComposite = blendToComposite(style.stroke.blend);
  const sourceStrokeColor = strokeUsesSourceColor(style);
  // A hatch always paints through `fillPaint`, so — unlike a texture, whose
  // bitmap may still be synthesising — its batches never carry a flat colour.
  const usePattern =
    style.fill.mode === 'pattern' ||
    (style.fill.mode === 'texture' && (options.usePattern ?? fillPattern != null));
  const styledFill = style.fill.mode !== 'none';
  const strokeOn = style.stroke.enabled;
  // `useSourceWidth` with an explicit non-zero width still means "use my width":
  // presets in the wild set `width` without also clearing `useSourceWidth`.
  const overrideWidth = !style.stroke.useSourceWidth || style.stroke.width > 0;
  const styleDash = style.stroke.dash.length > 0 ? style.stroke.dash : null;

  const batches: Batch[] = [];
  const texts: PlanItem[] = [];
  let last: Batch | null = null;
  const stats: LayerPaintStats = { items: 0, batches: 0, fills: 0, strokes: 0 };

  for (const item of items) {
    if (skip?.has(item.index)) continue;
    if (item.kind === 'image') continue;
    if (item.kind === 'text') {
      if (options.drawText !== false) texts.push(item);
      continue;
    }
    if (item.path.length === 0) continue;
    stats.items++;

    const closed = closedFlags ? closedFlags[item.index] === 1 : true;

    /* ---- fill ---- */
    let fillColor: string | null = null;
    let fillAlpha = 0;
    if (styledFill) {
      if (wantsStyledFill(item, closed, fillOverride)) {
        fillColor = usePattern ? null : style.fill.color;
        fillAlpha = style.fill.opacity;
      }
    } else if (item.fillColor && item.kind !== 'stroke') {
      fillColor = item.fillColor;
      fillAlpha = item.fillAlpha;
    }

    if (fillAlpha > 0) {
      const key = `f|${fillColor ?? 'tex'}|${fillAlpha}|${item.fillRule}`;
      if (last && last.kind === 'fill' && last.key === key) {
        replayPath(item.path, last.path);
      } else {
        const path = new Path2D();
        replayPath(item.path, path);
        last = {
          kind: 'fill',
          key,
          path,
          color: fillColor,
          alpha: fillAlpha,
          composite: fillComposite,
          rule: item.fillRule,
          width: 0,
          dash: [],
          dashPhase: 0,
          cap: 'butt',
          join: 'miter',
        };
        batches.push(last);
      }
    }

    /* ---- stroke ---- */
    if (!strokeOn) continue;
    const sourceStroked = item.kind === 'stroke' || item.kind === 'fillstroke';
    const strokeColor = sourceStrokeColor
      ? (item.strokeColor ?? (sourceStroked ? style.stroke.color : null))
      : style.stroke.color;
    if (!strokeColor) continue;
    // With a source colour we only stroke what the PDF stroked; an explicit
    // colour override also outlines source-filled shapes (buildings, water).
    if (sourceStrokeColor && !sourceStroked) continue;
    const strokeAlpha = (sourceStroked ? item.strokeAlpha : 1) * style.stroke.opacity;
    if (strokeAlpha <= 0) continue;

    const rawWidth = overrideWidth ? style.stroke.width : item.lineWidth;
    const width = rawWidth > 0 ? Math.max(rawWidth, hairline) : hairline;
    const dash = styleDash ?? (item.dash.length ? item.dash : null);
    const dashPhase = styleDash ? 0 : item.dashPhase;
    const dashKey = dash ? dash.join(',') + ':' + dashPhase : '';
    const key = `s|${strokeColor}|${strokeAlpha}|${width}|${dashKey}|${item.lineCap}|${item.lineJoin}`;

    if (last && last.kind === 'stroke' && last.key === key) {
      replayPath(item.path, last.path);
    } else {
      const path = new Path2D();
      replayPath(item.path, path);
      last = {
        kind: 'stroke',
        key,
        path,
        color: strokeColor,
        alpha: strokeAlpha,
        composite: strokeComposite,
        rule: 'nonzero',
        width,
        dash: dash ?? [],
        dashPhase,
        cap: item.lineCap,
        join: item.lineJoin,
      };
      batches.push(last);
    }
  }

  return { batches, texts, usePattern, items: stats.items };
}

/** Phase 2 — replay the batches into a context, in the order they were opened. */
export function paintLayerBatches(
  ctx: Ctx2D,
  built: LayerBatches,
  style: LayerStyle,
  options: Pick<LayerPaintOptions, 'scale' | 'fillPattern' | 'fillPaint'>,
): LayerPaintStats {
  const { batches, texts } = built;
  const fillPattern = options.fillPattern ?? null;
  const fillPaint = options.fillPaint ?? null;
  const stats: LayerPaintStats = { items: built.items, batches: 0, fills: 0, strokes: 0 };

  for (const batch of batches) {
    ctx.globalCompositeOperation = batch.composite;
    ctx.globalAlpha = 1;
    if (batch.kind === 'fill') {
      if (batch.color) {
        ctx.fillStyle = rgba(batch.color, batch.alpha);
        ctx.fill(batch.path, batch.rule);
      } else if (fillPaint && fillPaint.length > 0) {
        // One `fill()` per coat, over the same geometry: the wash first, then
        // each hatch family. Where two families cross, the ink doubles up —
        // which is what a real cross-hatch does with a pen.
        for (const step of fillPaint) {
          ctx.globalAlpha = batch.alpha * step.alpha;
          ctx.fillStyle = step.paint;
          ctx.fill(batch.path, batch.rule);
        }
        ctx.globalAlpha = 1;
      } else if (fillPattern) {
        ctx.fillStyle = fillPattern;
        ctx.globalAlpha = batch.alpha;
        ctx.fill(batch.path, batch.rule);
      }
      stats.fills++;
    } else {
      ctx.strokeStyle = rgba(batch.color as string, batch.alpha);
      ctx.lineWidth = batch.width;
      ctx.lineCap = batch.cap;
      ctx.lineJoin = batch.join;
      if (batch.dash.length) {
        ctx.setLineDash(batch.dash as number[]);
        ctx.lineDashOffset = batch.dashPhase;
      } else {
        ctx.setLineDash([]);
        ctx.lineDashOffset = 0;
      }
      ctx.stroke(batch.path);
      stats.strokes++;
    }
  }
  stats.batches = batches.length;

  if (texts.length) paintText(ctx, texts, style, options.scale);

  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.setLineDash([]);
  return stats;
}

/** System stacks substituted for the PDF's own face. */
const FONT_STACKS: Record<TextFontFamily, string> = {
  sans: 'ui-sans-serif, system-ui, "Helvetica Neue", Arial, sans-serif',
  serif: 'ui-serif, Georgia, "Times New Roman", Times, serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
};

/**
 * Font size used for the *local* text space, in "em px".
 *
 * Glyphs are laid out at this size and then scaled onto the page by the run
 * matrix, so the number only sets numeric precision — the rasteriser still sees
 * the fully composed CTM and renders at output resolution. 100 keeps the
 * `measureText` ratio well away from Canvas' sub-pixel rounding.
 */
const EM = 100;

/** Keep a substituted face from being stretched into nonsense. */
const MIN_SQUEEZE = 0.5;
const MAX_SQUEEZE = 2;

/**
 * Labels are re-drawn from `text.str`, never re-rasterised from the PDF's
 * glyphs — core deliberately keeps no font programs.
 *
 * Every run carries the full glyph transform (`PlanTextInfo.matrix`: `Tfs·Th`,
 * the rise, `Tm`, the page CTM **and** the y-flip that turns PDF's y-up glyph
 * space into Canvas' y-down one). Drawing under that matrix is what makes
 * rotated labels come out upright and in place instead of mirrored — the old
 * code dropped the matrix entirely and drew axis-aligned at the baseline point,
 * which only ever looked right for unrotated runs.
 *
 * On top of the transform the run is squeezed horizontally to the advance width
 * the PDF recorded, so a substituted face still ends where CAD ended it.
 */
function paintText(ctx: Ctx2D, items: readonly PlanItem[], style: LayerStyle, scale: number): void {
  const text = style.text;
  if (!text || !text.visible || text.opacity <= 0) return;

  const sizeScale = text.sizeScale > 0 ? text.sizeScale : 1;
  const font = `${EM}px ${FONT_STACKS[text.fontFamily] ?? FONT_STACKS.sans}`;
  const halo = text.halo;
  const haloOn = halo?.enabled === true && halo.width > 0 && halo.opacity > 0;

  ctx.save();
  // Labels are an overlay: keep them out of the layer's fill blend so a
  // multiplying ground texture cannot eat them.
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.font = font;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.setLineDash([]);

  for (const item of items) {
    const info = item.text;
    if (!info || !info.str) continue;

    const color = text.mode === 'source' ? (item.fillColor ?? item.strokeColor ?? text.color) : text.color;
    if (!color) continue;
    const alpha = (text.mode === 'source' ? item.fillAlpha : 1) * text.opacity;
    if (alpha <= 0) continue;

    const m = info.matrix;
    if (!m) continue;

    // Horizontal squeeze: match the PDF's advance, measured in em units so the
    // comparison is independent of `sizeScale` and of the local `EM`.
    let squeeze = 1;
    if (info.width > 0 && info.fontSize > 0) {
      const measuredEm = ctx.measureText(info.str).width / EM;
      if (measuredEm > 0) {
        const targetEm = info.width / info.fontSize;
        const ratio = targetEm / measuredEm;
        if (Number.isFinite(ratio)) squeeze = Math.min(MAX_SQUEEZE, Math.max(MIN_SQUEEZE, ratio));
      }
    }

    const kx = (sizeScale * squeeze) / EM;
    const ky = sizeScale / EM;
    let a = m[0] * kx;
    let b = m[1] * kx;
    let c = m[2] * ky;
    let d = m[3] * ky;
    if (text.upright) {
      // Keep the run's size and handedness, drop its rotation/skew. The
      // baseline origin (m[4], m[5]) is untouched, so the label stays put.
      const flip = m[0] * m[3] - m[1] * m[2] < 0 ? -1 : 1;
      a = Math.hypot(m[0], m[1]) * kx;
      b = 0;
      c = 0;
      d = Math.hypot(m[2], m[3]) * ky * flip;
    }
    if (!Number.isFinite(a) || !Number.isFinite(d) || (a === 0 && b === 0)) continue;

    ctx.save();
    ctx.transform(a, b, c, d, m[4], m[5]);
    if (haloOn) {
      // `width` is a page-pt stroke width; convert through the local unit size.
      const unit = Math.sqrt(Math.abs(a * d - b * c)) || 1;
      const minWidth = 1 / (scale * unit);
      ctx.lineWidth = Math.max(halo.width / unit, minWidth);
      ctx.strokeStyle = rgba(halo.color, halo.opacity * text.opacity);
      ctx.strokeText(info.str, 0, 0);
    }
    ctx.fillStyle = rgba(color, alpha);
    ctx.fillText(info.str, 0, 0);
    ctx.restore();
  }

  ctx.restore();
}

/**
 * Does each item's path enclose an area?
 *
 * Computed once per document (a single pass over the flat path buffers) and
 * consulted by {@link wantsStyledFill}. An explicit `Close` command counts, and
 * so does a subpath whose last point lands back on its first — CAD polygons are
 * often written out without `h`.
 */
export function computeClosedFlags(
  items: readonly PlanItem[],
  tolerancePt = 1e-3,
): Uint8Array {
  let max = 0;
  for (const item of items) if (item.index > max) max = item.index;
  const flags = new Uint8Array(max + 1);
  for (const item of items) {
    if (item.kind === 'fill' || item.kind === 'fillstroke') {
      flags[item.index] = 1;
      continue;
    }
    if (item.path.length === 0) continue;
    flags[item.index] = pathEnclosesArea(item.path, tolerancePt) ? 1 : 0;
  }
  return flags;
}

/** The loose pass `fillOverride: 'closed'` consults — a {@link CLOSE_TOLERANCE_PT} gap counts. */
export function computeLooseClosedFlags(items: readonly PlanItem[]): Uint8Array {
  return computeClosedFlags(items, CLOSE_TOLERANCE_PT);
}
