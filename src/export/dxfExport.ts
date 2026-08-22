/**
 * DXF export — `PlanDocument` + `Project` → an AutoCAD 2018 drawing.
 *
 * This is the "give it back to the CAD" half of the tool: the PDF came out of
 * BricsCAD, was restyled here, and a landscape architect wants the styled result
 * back as layered vector geometry rather than a flat picture.
 *
 * ### What comes out
 *
 * | source | DXF |
 * | --- | --- |
 * | OCG layer | `LAYER` table entry (colour `62`+`420`, `6` linetype, `370` lineweight, transparency, frozen/off) |
 * | colour class inside a layer | `<layer>__<rrggbb>` sub-layer |
 * | stroked path | `LWPOLYLINE` per subpath (closed flag preserved) |
 * | filled path | `HATCH`, `SOLID` pattern, one boundary loop per subpath |
 * | Bézier | flattened to the polyline within `flattenTolerance` pt, or `SPLINE` |
 * | detected circle | `CIRCLE` |
 * | text run | `TEXT` (or `MTEXT`) drawn from `text.str` — never the PDF glyphs |
 * | textured fill / tree sprites | per-layer PNG + `IMAGE` entity + `IMAGEDEF` |
 *
 * ### Why layers get split by colour
 *
 * `CONTRACTS.md` §8 is blunt about it: one OCG mixes several colour classes.
 * `skica hatchi` alone holds 43,642 pink hatch strokes, three greens of area
 * fill and the blue water. A single DXF layer for it would be unusable — you
 * could not freeze the hatch without losing the meadows. So every distinct
 * resolved colour inside a layer becomes its own `<layer>__<rrggbb>` sub-layer,
 * and the entities on it inherit colour BYLAYER.
 *
 * That is also why every colour resolved below goes through
 * {@link LayerStyleResolver}: the same split exists in the styling model as
 * `LayerStyle.rules`, and an item a rule claimed is painted by *that* style, not
 * by the layer's.
 *
 * ### Units
 *
 * Page points are paper: `1 pt = 25.4/72 mm`. `scaleDenominator` turns paper
 * into ground truth (a 1:500 plan means 1 paper-mm is 500 real mm), and `units`
 * picks the drawing unit. Defaults (`1`, `'mm'`) give "1 drawing unit = 1 mm at
 * the PDF's own page size", i.e. a 1:1 paper copy.
 *
 * Nothing in here touches the DOM unless raster images are requested, so the
 * whole vector path runs under Node — which is what `scripts/dxf-export.ts`
 * uses to regenerate `samples/tloris.dxf`.
 */

import { detectCircle } from '../core/path';
import {
  firstMatchingRule,
  layerRules,
  resolveStrokeMode,
  paintOrder,
  ruleLayerStyle,
  styleFor,
} from '../core/project';
import { PathCmd } from '../types';
import type {
  CircleInfo,
  LayerRule,
  LayerStyle,
  PathData,
  PlanDocument,
  PlanItem,
  Project,
  Rect,
} from '../types';
import {
  buildAnnotations,
  loadSwatchAssets,
  renderSwatchCanvas,
  swatchFallbackColor,
  swatchIsFlat,
  type AnnotShape,
} from '../engine/annotations';
import { canvasToBlob, type AnyCanvas } from '../engine/canvas';
import {
  DxfWriter,
  INSUNITS,
  LW_DEFAULT,
  nearestAci,
  parseHexColor,
  sanitizeName,
  snapLineweight,
  type DxfEntity,
  type DxfHatchLoop,
  type DxfPoint,
} from './dxfWriter';

/* ------------------------------------------------------------------ */
/* Options                                                             */
/* ------------------------------------------------------------------ */

export type DxfUnits = 'mm' | 'm';

export interface LayerImageRequest {
  doc: PlanDocument;
  project: Project;
  layerId: string;
  /** Requested raster resolution. The renderer may return less. */
  dpi: number;
  signal?: AbortSignal;
}

export interface LayerImageResult {
  blob: Blob;
  /** Pixel size of the raster. */
  width: number;
  height: number;
  /**
   * Region of the page the raster covers, in page pt. Defaults to the whole
   * page — a renderer that crops to the layer's own extent returns that rect
   * instead, and the `IMAGE` entity is placed and sized from it.
   */
  rect?: Rect;
}

/**
 * Renders one styled layer to a transparent raster.
 * Injected so the vector path stays DOM-free (and testable under Node).
 */
export type LayerImageRenderer = (req: LayerImageRequest) => Promise<LayerImageResult | null>;

export interface DxfExportOptions {
  /**
   * Plan scale denominator: `500` for M 1:500. Multiplies paper size into
   * ground size. Default `1` (a 1:1 paper copy).
   */
  scaleDenominator?: number;
  /** Drawing unit. Default `'mm'`. */
  units?: DxfUnits;
  /** Bézier flattening tolerance, in page pt. Default `0.1`. */
  flattenTolerance?: number;
  /**
   * `'flatten'` turns every curve into polyline vertices — simpler, and every
   * reader understands it. `'spline'` emits one cubic `SPLINE` per Bézier
   * segment, which survives editing better but is heavier.
   */
  curves?: 'flatten' | 'spline';
  /** Emit per-layer PNGs + `IMAGE` entities for textured/symbol layers. Default `true`. */
  images?: boolean;
  /** Resolution for those PNGs. Default `150`. */
  imageDpi?: number;
  /** Split each layer into `<layer>__<rrggbb>` sub-layers. Default `true`. */
  subLayers?: boolean;
  /** How to write `text` items. Default `'text'`. */
  text?: 'text' | 'mtext' | 'none';
  /**
   * Recover linework the style switched off (`stroke.enabled === false`) onto a
   * frozen `<layer>__hidden` sub-layer, at its PDF colour and width.
   *
   * Off by default because it is large — the Moody preset hides every stroke,
   * so this is the difference between a 3,000-entity file and a 47,000-entity
   * one — but a CAD deliverable usually wants the geometry back.
   */
  includeHiddenStrokes?: boolean;
  /**
   * Write the north arrow, scale bar and legend onto a single `ANNOTATIONS`
   * layer — lines and TEXT, with each legend chip as an `IMAGE`. Default `true`.
   */
  annotations?: boolean;
  /** Base name for the `.dxf` and its images. Default from `project.name`. */
  baseName?: string;
  /** Override the raster renderer (defaults to the engine one). */
  renderLayerImage?: LayerImageRenderer;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

export interface DxfImageFile {
  name: string;
  blob: Blob;
  width: number;
  height: number;
}

export interface DxfExportStats {
  /** Includes layer `0`. */
  layers: number;
  entities: number;
  /** DXF layer name → entity count. */
  byLayer: Record<string, number>;
  /** DXF layer name → entity type → count. */
  byLayerType: Record<string, Record<string, number>>;
  /** Every name written into the LAYER table, including `0`. */
  layerTable: string[];
  /** Drawing units per page point. */
  unitsPerPt: number;
  /** Doc layer id → DXF base layer name. */
  layerNames: Record<string, string>;
}

export interface DxfExportResult {
  dxf: string;
  images: DxfImageFile[];
  stats: DxfExportStats;
}

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

const PT_TO_MM = 25.4 / 72;
const DEFAULT_TOLERANCE = 0.1;
const DEFAULT_IMAGE_DPI = 150;

/** The one layer every annotation entity goes on. */
export const DXF_ANNOTATION_LAYER = 'ANNOTATIONS';

/**
 * Ascender / em-box-middle offsets above the baseline, in em.
 *
 * The annotation IR anchors text the way Canvas does (`top` / `middle` /
 * `alphabetic`); DXF `TEXT` only has a baseline origin, so the other two are
 * approximated from Helvetica's metrics — the same constants the PDF writer
 * uses, so the two exports place a legend row identically.
 */
const DXF_TEXT_ASCENT = 0.73;
const DXF_TEXT_MIDDLE = 0.32;
/** Mean glyph advance as a fraction of the em; see `fitLabel` in the engine. */
const DXF_EM_WIDTH = 0.58;

/**
 * Cap on a single layer raster.
 *
 * ## What the alpha-recovery pass really costs
 *
 * Counting only the buffers this file allocates gets the answer wrong by more
 * than a factor of two. Those are three — the white pass's `ImageData` copy,
 * the black canvas and *its* copy (the white canvas is released the moment its
 * pixels are read) — so 12 bytes per pixel. But each `renderTileInto` call
 * hands the layer to the engine, and a buffered pass rents full-size canvases
 * from the renderer's `CanvasPool` while it works:
 *
 * | | full-size buffers |
 * | --- | --- |
 * | the pass's own layer buffer | 1 |
 * | `withDropShadow`: offset + blurred + result | 3 |
 * | `applyInnerShadow`: mask + inverted + blurred | 3 |
 * | `applyGrain` / feather: mask (+ blurred) | 1–2 |
 *
 * Four are live at once for a pass with a drop shadow — which `območje`, the
 * biggest raster on the sheet, has — and `CanvasPool.release` *keeps* them at
 * full size afterwards so the next layer can reuse them. That is another 16
 * bytes per pixel, for a real peak near 28, plus whatever the WebGL blur holds
 * on the GPU. At the old 24 Mpx cap that is ~670 MB, not the ~290 MB the cap
 * was chosen for — and ~380 MB of it stayed resident in the shared renderer's
 * pool after the export finished.
 *
 * ## So the raster is banded
 *
 * {@link renderLayerImageWithEngine} now recovers alpha a horizontal band at a
 * time ({@link BAND_BUDGET_PX}), which puts the 28-bytes-per-pixel term on the
 * band rather than on the whole layer — and, since the pool never sees a
 * full-size canvas, keeps it from retaining one either. What is left at full
 * size is the output buffer being assembled (4 B/px) and, at the very end, the
 * canvas it is put into (another 4). 40 Mpx therefore costs ~320 MB at the
 * peak — so the cap goes back up to the figure the exporter originally wanted,
 * this time with the arithmetic behind it.
 *
 * The band's `padPt` margin is rendered and thrown away, so this trades time
 * for memory: on the sample, `skica hatchi` at 150 dpi takes ~28 s banded
 * against ~18 s in one piece. Verified equivalent — a 64×64 mean-RGBA grid
 * over the two rasters differs by 0.008/255 on average with no row standing
 * out, which is 8-bit rounding at the compositing boundary rather than a seam.
 *
 * The layered-PDF exporter's own cap (`DEFAULT_MAX_RASTER_PIXELS`) is
 * deliberately left where it is: it rasterises through a different path that
 * has not been banded, so it keeps the conservative number.
 *
 * Past the cap the dpi is lowered rather than the export failing.
 */
const MAX_IMAGE_PX = 40_000_000;
/**
 * Pixels per alpha-recovery band.
 *
 * The band carries the full ~28 bytes per pixel of {@link MAX_IMAGE_PX}'s
 * arithmetic, so 4 Mpx is ~112 MB of working set — which, next to the 160 MB
 * output buffer a 40 Mpx layer needs, is what puts the peak at ~320 MB.
 */
const BAND_BUDGET_PX = 4_000_000;
/**
 * Minimum band height, as a multiple of the effect margin.
 *
 * Every band is rendered with `padPt` extra rows above and below and then
 * cropped, so a band only `2 × pad` tall would render every row twice. Four
 * caps the redundant work at 50%. `območje`'s drop shadow (blur 17, offset 9)
 * reaches 60 pt — 125 px at 150 dpi — so its bands are at least 500 rows even
 * where {@link BAND_BUDGET_PX} would ask for fewer.
 */
const MIN_BAND_PAD_MULTIPLE = 4;

/** Canonical linetype dash patterns, in *paper* mm. */
const STANDARD_PATTERNS: Record<string, number[]> = {
  DASHED: [3, -2],
  DOT: [0, -2],
  DASHDOT: [6, -2, 0, -2],
};

/* ------------------------------------------------------------------ */
/* Geometry                                                            */
/* ------------------------------------------------------------------ */

interface Subpath {
  /** `[x, y, x, y, …]` in page pt. */
  pts: number[];
  closed: boolean;
}

/** Squared distance from `(px,py)` to the segment `(ax,ay)-(bx,by)`. */
function segDistSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len = dx * dx + dy * dy;
  let t = len === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const qx = ax + t * dx - px;
  const qy = ay + t * dy - py;
  return qx * qx + qy * qy;
}

/**
 * Adaptive cubic flattening: subdivide until both control points sit within
 * `tol` of the chord. Depth is capped so a degenerate (NaN-adjacent) curve can
 * never spin.
 */
function flattenCubic(
  out: number[],
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
  tolSq: number,
  depth: number,
): void {
  if (
    depth >= 16 ||
    (segDistSq(x1, y1, x0, y0, x3, y3) <= tolSq && segDistSq(x2, y2, x0, y0, x3, y3) <= tolSq)
  ) {
    out.push(x3, y3);
    return;
  }
  const x01 = (x0 + x1) / 2;
  const y01 = (y0 + y1) / 2;
  const x12 = (x1 + x2) / 2;
  const y12 = (y1 + y2) / 2;
  const x23 = (x2 + x3) / 2;
  const y23 = (y2 + y3) / 2;
  const xa = (x01 + x12) / 2;
  const ya = (y01 + y12) / 2;
  const xb = (x12 + x23) / 2;
  const yb = (y12 + y23) / 2;
  const xm = (xa + xb) / 2;
  const ym = (ya + yb) / 2;
  flattenCubic(out, x0, y0, x01, y01, xa, ya, xm, ym, tolSq, depth + 1);
  flattenCubic(out, xm, ym, xb, yb, x23, y23, x3, y3, tolSq, depth + 1);
}

/**
 * Split `PathData` into subpaths, flattening curves to `tol` page pt.
 *
 * `src/core/path.ts#flattenPath` exists but joins every subpath into one array
 * at a fixed 8 steps per curve and drops the close flag — both of which a DXF
 * needs to keep, so this walks the data itself.
 */
export function flattenSubpaths(data: PathData, tol = DEFAULT_TOLERANCE): Subpath[] {
  const tolSq = Math.max(1e-9, tol * tol);
  const subs: Subpath[] = [];
  let cur: Subpath | null = null;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;

  const start = (x: number, y: number): void => {
    cur = { pts: [x, y], closed: false };
    subs.push(cur);
    cx = sx = x;
    cy = sy = y;
  };
  const ensure = (): Subpath => {
    if (!cur) start(cx, cy);
    return cur as unknown as Subpath;
  };

  for (let i = 0, n = data.length; i < n; ) {
    switch (data[i++]) {
      case PathCmd.MoveTo:
        start(data[i++], data[i++]);
        break;
      case PathCmd.LineTo: {
        const s = ensure();
        cx = data[i++];
        cy = data[i++];
        s.pts.push(cx, cy);
        break;
      }
      case PathCmd.CurveTo: {
        const s = ensure();
        const x1 = data[i++];
        const y1 = data[i++];
        const x2 = data[i++];
        const y2 = data[i++];
        const x = data[i++];
        const y = data[i++];
        flattenCubic(s.pts, cx, cy, x1, y1, x2, y2, x, y, tolSq, 0);
        cx = x;
        cy = y;
        break;
      }
      case PathCmd.QuadTo: {
        const s = ensure();
        const qx = data[i++];
        const qy = data[i++];
        const x = data[i++];
        const y = data[i++];
        // Elevate to a cubic so one flattener serves both.
        flattenCubic(
          s.pts,
          cx,
          cy,
          cx + (2 / 3) * (qx - cx),
          cy + (2 / 3) * (qy - cy),
          x + (2 / 3) * (qx - x),
          y + (2 / 3) * (qy - y),
          x,
          y,
          tolSq,
          0,
        );
        cx = x;
        cy = y;
        break;
      }
      case PathCmd.Close: {
        if (cur) {
          (cur as Subpath).closed = true;
          cx = sx;
          cy = sy;
          cur = null;
        }
        break;
      }
      default:
        i = n;
        break;
    }
  }

  const out: Subpath[] = [];
  for (const s of subs) {
    if (s.pts.length < 4) continue;
    // A path that walks back to its start without a `Close` is closed too — CAD
    // hatch boundaries arrive that way often enough to matter.
    if (!s.closed) {
      const dx = s.pts[0] - s.pts[s.pts.length - 2];
      const dy = s.pts[1] - s.pts[s.pts.length - 1];
      if (dx * dx + dy * dy < 1e-8) s.closed = true;
    }
    // A closed loop must not repeat its first vertex: LWPOLYLINE's closed flag
    // and HATCH's closed boundary both imply the wrap-around segment.
    if (s.closed && s.pts.length >= 6) {
      const dx = s.pts[0] - s.pts[s.pts.length - 2];
      const dy = s.pts[1] - s.pts[s.pts.length - 1];
      if (dx * dx + dy * dy < 1e-8) s.pts.length -= 2;
    }
    if (s.pts.length >= 4) out.push(s);
  }
  return out;
}

/** The cubic control points of `data`, for `curves: 'spline'`. */
function cubicSegments(data: PathData): number[][] {
  const segs: number[][] = [];
  let cx = 0;
  let cy = 0;
  for (let i = 0, n = data.length; i < n; ) {
    switch (data[i++]) {
      case PathCmd.MoveTo:
      case PathCmd.LineTo:
        cx = data[i++];
        cy = data[i++];
        break;
      case PathCmd.CurveTo: {
        const x1 = data[i++];
        const y1 = data[i++];
        const x2 = data[i++];
        const y2 = data[i++];
        const x = data[i++];
        const y = data[i++];
        segs.push([cx, cy, x1, y1, x2, y2, x, y]);
        cx = x;
        cy = y;
        break;
      }
      case PathCmd.QuadTo: {
        const qx = data[i++];
        const qy = data[i++];
        const x = data[i++];
        const y = data[i++];
        segs.push([
          cx,
          cy,
          cx + (2 / 3) * (qx - cx),
          cy + (2 / 3) * (qy - cy),
          x + (2 / 3) * (qx - x),
          y + (2 / 3) * (qy - y),
          x,
          y,
        ]);
        cx = x;
        cy = y;
        break;
      }
      case PathCmd.Close:
        break;
      default:
        i = n;
        break;
    }
  }
  return segs;
}

/* ------------------------------------------------------------------ */
/* Style resolution                                                    */
/* ------------------------------------------------------------------ */

/** Colour a filled item ends up with, `0xRRGGBB` or `null` when it does not fill. */
export function resolveFillColor(item: PlanItem, style: LayerStyle): number | null {
  if (item.kind !== 'fill' && item.kind !== 'fillstroke') return null;
  // A textured fill has no single colour — the raster carries the look — so the
  // outline keeps the item's own colour. That is also what keeps a mixed layer
  // like `skica hatchi` splitting into its real colour classes instead of
  // collapsing onto one tint.
  if (style.fill.mode === 'color') {
    return parseHexColor(style.fill.color) ?? parseHexColor(item.fillColor);
  }
  return parseHexColor(item.fillColor);
}

/**
 * Colour a stroked item ends up with, or `null` when the layer hides strokes.
 *
 * `includeHidden` matters more here than it looks: the Moody preset switches
 * strokes off for *every* layer, which is what makes the render read as flat
 * sage — but it would also drop the 43,642 hatch strokes and the 1,579
 * vegetation strokes from a CAD deliverable. With the flag on they come back at
 * their PDF colour and width, on a frozen sub-layer, so the drawing is complete
 * without cluttering the styled view.
 */
export function resolveStrokeColor(
  item: PlanItem,
  style: LayerStyle,
  includeHidden = false,
): number | null {
  if (item.kind !== 'stroke' && item.kind !== 'fillstroke') return null;
  if (!style.stroke.enabled) {
    return includeHidden ? (parseHexColor(item.strokeColor) ?? 0x000000) : null;
  }
  if (resolveStrokeMode(style.stroke) === 'source') {
    return parseHexColor(item.strokeColor) ?? parseHexColor(style.stroke.color);
  }
  return parseHexColor(style.stroke.color);
}

/**
 * A text run's DXF rotation, in degrees.
 *
 * `PlanTextInfo.angle` is the baseline direction in page space, which is
 * y-down; DXF is y-up, so the angle changes sign on the way out.
 */
function textRotationDeg(angle: number): number {
  if (!Number.isFinite(angle)) return 0;
  const deg = ((((-angle * 180) / Math.PI) % 360) + 360) % 360;
  return Math.abs(deg) < 1e-6 || Math.abs(deg - 360) < 1e-6 ? 0 : Math.round(deg * 1e6) / 1e6;
}

/** Stroke width in page pt, honouring `useSourceWidth`. */
function resolveWidthPt(item: PlanItem, style: LayerStyle): number {
  if (!style.stroke.enabled) return item.lineWidth; // recovered hidden linework
  return style.stroke.useSourceWidth ? item.lineWidth : style.stroke.width;
}

/**
 * The circle the engine would swap for a tree sprite, or `null`.
 *
 * Mirrors `engine/symbols.ts#planTrees`, **including its rescan**: core flags
 * `isCircleLike` at a fixed circularity of 0.9, but a lot of CAD vegetation is
 * a hand-drawn wobbly crown rather than a true circle, so a style asking for
 * less re-runs `detectCircle` at its own threshold. The shipped `moody` preset
 * sets `vegetacija.symbols.minCircularity: 0.58`, which is the difference
 * between 292 and 1,090 trees — and the tree positions are the datum this
 * export exists to carry.
 *
 * Symbol-replaced items are not drawn as themselves (their vector form would
 * double up on the raster); they become a `CIRCLE` on a `__trees` sub-layer.
 */
export function symbolCircle(item: PlanItem, style: LayerStyle): CircleInfo | null {
  const sym = style.symbols;
  if (sym.mode !== 'trees') return null;
  let circle = item.isCircleLike ? item.circle : null;
  if (!circle && sym.minCircularity < 0.9 && item.kind !== 'text' && item.kind !== 'image') {
    circle = detectCircle(item.path, {
      minCircularity: sym.minCircularity,
      minAspect: Math.max(0.3, sym.minCircularity * 0.55),
      minRadius: sym.minRadius,
      maxRadius: sym.maxRadius,
    });
  }
  if (!circle) return null;
  if (circle.r < sym.minRadius || circle.r > sym.maxRadius) return null;
  if (!sym.colorFilter) return circle;
  const wanted = sym.colorFilter.map((c) => c.toLowerCase());
  const fill = item.fillColor?.toLowerCase();
  const stroke = item.strokeColor?.toLowerCase();
  return wanted.some((c) => c === fill || c === stroke) ? circle : null;
}

/** {@link symbolCircle} as a predicate. */
export function isSymbolReplaced(item: PlanItem, style: LayerStyle): boolean {
  return symbolCircle(item, style) !== null;
}

/* ------------------------------------------------------------------ */
/* Colour sub-rules                                                    */
/* ------------------------------------------------------------------ */

/**
 * Per-item style resolution for a layer that carries colour sub-rules.
 *
 * `CONTRACTS.md` §8 is blunt that one OCG mixes several colour classes, and the
 * styling model answers that with `LayerStyle.rules`: the renderer paints a
 * layer as a base pass plus one pass per rule. Resolving only the layer style
 * here would export the *unstyled* look of everything a rule claimed — the
 * 43,642 pink hatch strokes that `sh-hatch` re-enables would vanish from a
 * `moody` DXF, because the layer's own `stroke.enabled` is `false`.
 *
 * The circle rescan is memoised per item: the census pass and the entity pass
 * both ask, and `detectCircle` is not free on a 44k-item layer.
 */
class LayerStyleResolver {
  readonly base: LayerStyle;
  /** Base style plus every rule's style — what "does this layer need X" asks. */
  readonly passStyles: LayerStyle[];
  private readonly rules: readonly LayerRule[];
  private readonly byRule = new Map<string, LayerStyle>();
  private readonly circles = new Map<number, CircleInfo | null>();

  constructor(style: LayerStyle) {
    this.base = style;
    this.rules = layerRules(style);
    for (const rule of this.rules) this.byRule.set(rule.id, ruleLayerStyle(style, rule));
    this.passStyles = [style, ...this.byRule.values()];
  }

  /** The style that paints `item`: the first matching rule's, else the layer's. */
  styleFor(item: PlanItem): LayerStyle {
    if (this.rules.length === 0) return this.base;
    const match = firstMatchingRule(item, this.rules);
    if (!match) return this.base;
    return this.byRule.get(match.id) ?? this.base;
  }

  symbolCircle(item: PlanItem): CircleInfo | null {
    const cached = this.circles.get(item.index);
    if (cached !== undefined) return cached;
    const circle = symbolCircle(item, this.styleFor(item));
    this.circles.set(item.index, circle);
    return circle;
  }
}

/* ------------------------------------------------------------------ */
/* Layer naming                                                        */
/* ------------------------------------------------------------------ */

/** Hands out unique, DXF-legal names. */
class NameRegistry {
  private readonly taken = new Set(['0']);

  unique(base: string, fallback = 'LAYER'): string {
    const clean = sanitizeName(base, fallback);
    if (!this.taken.has(clean.toUpperCase())) {
      this.taken.add(clean.toUpperCase());
      return clean;
    }
    for (let n = 2; ; n++) {
      const candidate = `${clean}_${n}`;
      if (!this.taken.has(candidate.toUpperCase())) {
        this.taken.add(candidate.toUpperCase());
        return candidate;
      }
    }
  }
}

/** Per-colour bucket collected in the census pass. */
interface ColorBucket {
  rgb: number;
  count: number;
  /** Page-pt stroke widths seen, so the layer can take the modal one. */
  widths: Map<number, number>;
  /** DXF layer name, filled in once the layer table is built. */
  layerName: string;
}

interface LayerPlan {
  layerId: string;
  name: string;
  /** The layer's own style — what the LAYER table entry describes. */
  style: LayerStyle;
  /** Per-item style resolution, so `style.rules` reach the entities. */
  resolver: LayerStyleResolver;
  buckets: Map<number, ColorBucket>;
  /** Dominant colour — what the base layer entry carries. */
  dominant: number;
  /** Set when the layer needs a raster (`__raster`) sub-layer. */
  rasterLayer: string | null;
  /** Set when the layer replaces circles with tree sprites. */
  treeLayer: string | null;
  /** Colour those circles had in the PDF. */
  treeColor: number;
  /** Set when style-hidden linework is being recovered onto a frozen sub-layer. */
  hiddenLayer: string | null;
  /** Colour census of that recovered linework. */
  hiddenBuckets: Map<number, ColorBucket>;
  hiddenDominant: number;
}

/* ------------------------------------------------------------------ */
/* Export                                                              */
/* ------------------------------------------------------------------ */

/**
 * Build the DXF text plus the raster side-files.
 *
 * The images are returned rather than written: the browser hands them to
 * {@link exportDxfZip}, and the Node harness writes them next to the `.dxf`.
 */

/**
 * `canvasToBlob`, but a failure returns `null` instead of throwing.
 *
 * A legend chip that cannot be rastered falls back to a solid HATCH; losing the
 * whole DXF over one 35 × 20 pt swatch would be absurd.
 */
async function canvasToBlobSafe(canvas: AnyCanvas): Promise<Blob | null> {
  try {
    return await canvasToBlob(canvas);
  } catch {
    return null;
  }
}

export async function exportDxf(
  doc: PlanDocument,
  sourceProject: Project,
  opts: DxfExportOptions = {},
): Promise<DxfExportResult> {
  // A DXF is CAD interchange, not a picture: the receiving draughtsman wants the
  // drawing whole, and `Project.clip` is a presentation choice — it cuts the
  // *composite*, which a vector entity cannot carry anyway. Dropping it here
  // rather than at the call site keeps the layer rasters below (which do go
  // through the engine, and would otherwise come back masked) consistent with
  // the vector geometry beside them. The UI says so on the Export DXF button.
  const project: Project =
    sourceProject.clip?.enabled === true
      ? { ...sourceProject, clip: { ...sourceProject.clip, enabled: false } }
      : sourceProject;
  const scaleDenominator = opts.scaleDenominator ?? 1;
  const units: DxfUnits = opts.units ?? 'mm';
  const tolerance = opts.flattenTolerance ?? DEFAULT_TOLERANCE;
  const curves = opts.curves ?? 'flatten';
  const wantImages = opts.images ?? true;
  const imageDpi = opts.imageDpi ?? DEFAULT_IMAGE_DPI;
  const useSubLayers = opts.subLayers ?? true;
  const textMode = opts.text ?? 'text';
  const keepHidden = opts.includeHiddenStrokes ?? false;
  const baseName = fileBase(opts.baseName ?? project.name ?? 'plan');

  /** Paper mm per drawing unit factor, and page pt → drawing unit. */
  const mmToUnit = scaleDenominator / (units === 'm' ? 1000 : 1);
  const unitsPerPt = PT_TO_MM * mmToUnit;
  const pageH = doc.pageSize.height;
  const X = (x: number): number => x * unitsPerPt;
  const Y = (y: number): number => (pageH - y) * unitsPerPt;

  const writer = new DxfWriter({
    insUnits: units === 'm' ? INSUNITS.meters : INSUNITS.millimeters,
    extMin: { x: 0, y: 0 },
    extMax: { x: X(doc.pageSize.width), y: Y(0) },
    comment: `Plan Render — ${project.name} — 1:${scaleDenominator} in ${units}`,
  });

  // The four the brief names, always present so a reader can retarget layers
  // onto them even when this particular project uses none.
  for (const [name, pattern] of Object.entries(STANDARD_PATTERNS)) {
    writer.addLineType({
      name,
      description: describePattern(name, pattern),
      pattern: pattern.map((v) => v * mmToUnit),
    });
  }

  /* ---- 1. census: which colours live on which layer ---- */

  const itemsByLayer = new Map<string, PlanItem[]>();
  for (const item of doc.items) {
    const bucket = itemsByLayer.get(item.layerId);
    if (bucket) bucket.push(item);
    else itemsByLayer.set(item.layerId, [item]);
  }

  const names = new NameRegistry();
  const plans: LayerPlan[] = [];

  for (const layerId of paintOrder(doc, project)) {
    const layer = doc.layerById.get(layerId);
    if (!layer) continue;
    const style = styleFor(project, layerId);
    const resolver = new LayerStyleResolver(style);
    const items = itemsByLayer.get(layerId) ?? [];
    const buckets = new Map<number, ColorBucket>();
    const hiddenBuckets = new Map<number, ColorBucket>();
    const treeBuckets = new Map<number, ColorBucket>();

    for (const item of items) {
      const itemStyle = resolver.styleFor(item);
      if (resolver.symbolCircle(item)) {
        // The sprite has no CAD colour; the circle it replaced does.
        bump(treeBuckets, parseHexColor(item.strokeColor ?? item.fillColor) ?? 0x000000, 0);
        continue;
      }
      if (item.kind === 'image') continue;
      if (item.kind === 'text') {
        if (textMode === 'none') continue;
        const rgb = resolveFillColor(item, itemStyle) ?? parseHexColor(item.fillColor) ?? 0x000000;
        bump(buckets, rgb, 0);
        continue;
      }
      const fill = resolveFillColor(item, itemStyle);
      if (fill !== null) bump(buckets, fill, 0);
      const stroke = resolveStrokeColor(item, itemStyle, keepHidden);
      if (stroke !== null) {
        bump(
          itemStyle.stroke.enabled ? buckets : hiddenBuckets,
          stroke,
          resolveWidthPt(item, itemStyle),
        );
      }
    }

    // A rule can be the only thing asking for a texture or for sprites — the
    // pond on `skica`, the forest stand on `skica hatchi` — so the raster
    // question is asked of every pass, not just the layer's own style.
    const needsRaster =
      wantImages &&
      resolver.passStyles.some((s) => s.fill.mode === 'texture' || s.symbols.mode !== 'none');
    if (
      buckets.size === 0 &&
      hiddenBuckets.size === 0 &&
      treeBuckets.size === 0 &&
      !needsRaster
    ) {
      continue;
    }

    const name = names.unique(layer.name, `LAYER_${layer.order}`);
    // A layer whose entire visible content became sprites still has a colour —
    // the one its circles were drawn in.
    const dominant = buckets.size > 0 ? dominantColor(buckets) : dominantColor(treeBuckets);
    plans.push({
      layerId,
      name,
      style,
      resolver,
      buckets,
      dominant,
      rasterLayer: null,
      treeLayer: treeBuckets.size > 0 ? names.unique(`${name}__trees`) : null,
      treeColor: dominantColor(treeBuckets),
      hiddenLayer: hiddenBuckets.size > 0 ? names.unique(`${name}__hidden`) : null,
      hiddenBuckets,
      hiddenDominant: dominantColor(hiddenBuckets),
    });
    if (needsRaster) plans[plans.length - 1].rasterLayer = names.unique(`${name}__raster`);
  }

  /* ---- 2. the LAYER table ---- */

  for (const plan of plans) {
    const { style } = plan;
    const lineType = linetypeFor(writer, style.stroke.dash, unitsPerPt, mmToUnit);
    const hidden = !style.visible || style.opacity === 0;

    writer.addLayer({
      name: plan.name,
      trueColor: plan.dominant,
      aci: nearestAci(plan.dominant),
      lineType,
      lineWeight: lineWeightFor(dominantWidth(plan.buckets, plan.dominant), unitsPerPt, mmToUnit),
      opacity: style.opacity,
      hidden,
    });

    if (useSubLayers && plan.buckets.size > 1) {
      for (const bucket of sortedBuckets(plan.buckets)) {
        bucket.layerName = names.unique(`${plan.name}__${hex6(bucket.rgb)}`);
        writer.addLayer({
          name: bucket.layerName,
          trueColor: bucket.rgb,
          aci: nearestAci(bucket.rgb),
          lineType,
          lineWeight: lineWeightFor(modal(bucket.widths), unitsPerPt, mmToUnit),
          opacity: style.opacity,
          hidden,
        });
      }
    } else {
      for (const bucket of plan.buckets.values()) bucket.layerName = plan.name;
    }

    if (plan.treeLayer) {
      writer.addLayer({
        name: plan.treeLayer,
        trueColor: plan.treeColor,
        aci: nearestAci(plan.treeColor),
        lineType: 'CONTINUOUS',
        lineWeight: LW_DEFAULT,
        opacity: style.opacity,
        hidden,
      });
    }
    if (plan.rasterLayer) {
      writer.addLayer({
        name: plan.rasterLayer,
        trueColor: plan.dominant,
        aci: nearestAci(plan.dominant),
        lineType: 'CONTINUOUS',
        lineWeight: LW_DEFAULT,
        opacity: style.opacity,
        hidden,
      });
    }
    if (plan.hiddenLayer) {
      // Frozen: the style deliberately hid this linework, so it must not show up
      // when the drawing is opened — it is there to be thawed on purpose.
      writer.addLayer({
        name: plan.hiddenLayer,
        trueColor: plan.hiddenDominant,
        aci: nearestAci(plan.hiddenDominant),
        lineType: 'CONTINUOUS',
        lineWeight: lineWeightFor(
          dominantWidth(plan.hiddenBuckets, plan.hiddenDominant),
          unitsPerPt,
          mmToUnit,
        ),
        hidden: true,
      });
      for (const bucket of plan.hiddenBuckets.values()) bucket.layerName = plan.hiddenLayer;
    }
  }

  /* ---- 3. entities ---- */

  const byLayer: Record<string, number> = {};
  const byLayerType: Record<string, Record<string, number>> = {};
  const bump1 = (name: string, type: string): void => {
    byLayer[name] = (byLayer[name] ?? 0) + 1;
    const types = (byLayerType[name] ??= {});
    types[type] = (types[type] ?? 0) + 1;
  };
  const emit = (entity: DxfEntity): void => {
    writer.addEntity(entity);
    bump1(entity.layer, entity.type);
  };

  let done = 0;
  for (const plan of plans) {
    throwIfAborted(opts.signal);
    const items = itemsByLayer.get(plan.layerId) ?? [];

    for (const item of items) {
      if (item.kind === 'image') continue;
      const style = plan.resolver.styleFor(item);
      // A textured fill's look lives in its raster; emitting SOLID hatches
      // under it would both hide the image and lie about the colour, so those
      // items contribute outlines only.
      const fillAsHatch = style.fill.mode !== 'texture';

      const tree = plan.resolver.symbolCircle(item);
      if (tree) {
        if (plan.treeLayer) {
          emit({
            type: 'CIRCLE',
            layer: plan.treeLayer,
            cx: X(tree.cx),
            cy: Y(tree.cy),
            r: tree.r * unitsPerPt,
          });
        }
        continue;
      }

      if (item.kind === 'text') {
        if (textMode === 'none' || !item.text || item.text.str.trim() === '') continue;
        const rgb = resolveFillColor(item, style) ?? parseHexColor(item.fillColor) ?? 0x000000;
        const layerName = plan.buckets.get(rgb)?.layerName ?? plan.name;
        const common = {
          layer: layerName,
          x: X(item.text.x),
          y: Y(item.text.y),
          height: Math.max(1e-6, item.text.fontSize * unitsPerPt),
          text: item.text.str,
          // CAD writes contour elevations and path names *along* the feature
          // they annotate: 54 of this sample's 144 runs are rotated. The page
          // is y-down and DXF is y-up, so the baseline angle changes sign.
          rotation: textRotationDeg(item.text.angle),
        };
        emit(
          textMode === 'mtext'
            ? { type: 'MTEXT', ...common, width: item.text.width * unitsPerPt }
            : { type: 'TEXT', ...common, mirrored: item.text.mirrored },
        );
        continue;
      }

      const fillRgb = resolveFillColor(item, style);
      const strokeRgb = resolveStrokeColor(item, style, keepHidden);
      if (fillRgb === null && strokeRgb === null) continue;
      const strokeBuckets = style.stroke.enabled ? plan.buckets : plan.hiddenBuckets;

      const subs = flattenSubpaths(item.path, tolerance);
      if (subs.length === 0) continue;

      /* --- fill --- */
      if (fillRgb !== null) {
        const layerName = plan.buckets.get(fillRgb)?.layerName ?? plan.name;
        const alpha = clamp01(item.fillAlpha * style.fill.opacity);
        if (fillAsHatch) {
          const loops: DxfHatchLoop[] = [];
          for (const s of subs) {
            if (s.pts.length < 6) continue; // a 2-point "loop" has no area
            loops.push({ points: toPoints(s.pts, X, Y) });
          }
          if (loops.length > 0) {
            emit({
              type: 'HATCH',
              layer: layerName,
              loops,
              // PDF's even-odd rule is DXF's odd-parity hatch style; nonzero has
              // no DXF equivalent, and odd parity is the safer approximation
              // (islands stay holes rather than filling solid).
              style: 0,
              ...colorOverride(layerName, fillRgb, plan),
              opacity: alpha,
            });
          }
        } else {
          for (const s of subs) {
            emit({
              type: 'LWPOLYLINE',
              layer: layerName,
              points: toPoints(s.pts, X, Y),
              closed: true,
              ...colorOverride(layerName, fillRgb, plan),
              opacity: alpha,
            });
          }
        }
      }

      /* --- stroke --- */
      if (strokeRgb !== null) {
        const layerName = strokeBuckets.get(strokeRgb)?.layerName ?? plan.name;
        const alpha = clamp01(item.strokeAlpha * style.stroke.opacity);
        const widthPt = resolveWidthPt(item, style);
        const layerWeight = lineWeightFor(
          modal(strokeBuckets.get(strokeRgb)?.widths ?? new Map()),
          unitsPerPt,
          mmToUnit,
        );
        const weight = lineWeightFor(widthPt, unitsPerPt, mmToUnit);
        const override = weight === layerWeight ? {} : { lineWeight: weight };

        // A near-perfect circle round-trips far better as a CIRCLE than as 60
        // flattened vertices — and a CAD user can snap to its centre again.
        if (item.circle && isRoundEnough(item.circle.rx, item.circle.ry) && subs.length === 1) {
          emit({
            type: 'CIRCLE',
            layer: layerName,
            cx: X(item.circle.cx),
            cy: Y(item.circle.cy),
            r: item.circle.r * unitsPerPt,
            ...colorOverride(layerName, strokeRgb, plan),
            ...override,
            opacity: alpha,
          });
        } else if (curves === 'spline' && hasCurves(item.path)) {
          for (const seg of cubicSegments(item.path)) {
            emit({
              type: 'SPLINE',
              layer: layerName,
              degree: 3,
              knots: [0, 0, 0, 0, 1, 1, 1, 1],
              controlPoints: [
                { x: X(seg[0]), y: Y(seg[1]) },
                { x: X(seg[2]), y: Y(seg[3]) },
                { x: X(seg[4]), y: Y(seg[5]) },
                { x: X(seg[6]), y: Y(seg[7]) },
              ],
              ...colorOverride(layerName, strokeRgb, plan),
              ...override,
              opacity: alpha,
            });
          }
        } else {
          for (const s of subs) {
            emit({
              type: 'LWPOLYLINE',
              layer: layerName,
              points: toPoints(s.pts, X, Y),
              closed: s.closed,
              ...colorOverride(layerName, strokeRgb, plan),
              ...override,
              opacity: alpha,
            });
          }
        }
      }
    }

    done++;
    opts.onProgress?.((done / Math.max(1, plans.length)) * (wantImages ? 0.7 : 1));
  }

  /* ---- 4. rasters ---- */

  const images: DxfImageFile[] = [];
  const rasterPlans = plans.filter((p) => p.rasterLayer !== null);
  if (wantImages && rasterPlans.length > 0) {
    const render = opts.renderLayerImage ?? renderLayerImageWithEngine;
    for (let i = 0; i < rasterPlans.length; i++) {
      throwIfAborted(opts.signal);
      const plan = rasterPlans[i];
      let result: LayerImageResult | null = null;
      try {
        result = await render({
          doc,
          project,
          layerId: plan.layerId,
          dpi: imageDpi,
          signal: opts.signal,
        });
      } catch {
        result = null; // a missing raster must not lose the vector export
      }
      if (result) {
        const name = `${baseName}_${fileBase(plan.name)}.png`;
        images.push({ name, blob: result.blob, width: result.width, height: result.height });
        // A renderer may crop to the layer's own extent; without a rect the
        // raster is assumed to cover the whole page.
        const rect = result.rect ?? { x: 0, y: 0, w: doc.pageSize.width, h: doc.pageSize.height };
        const uX = (rect.w * unitsPerPt) / result.width;
        const vY = (rect.h * unitsPerPt) / result.height;
        const defHandle = writer.addImageDef(
          {
            path: `.\\${name}`,
            pixelWidth: result.width,
            pixelHeight: result.height,
            unitsPerPixelX: uX,
            unitsPerPixelY: vY,
          },
          fileBase(plan.name).toUpperCase(),
        );
        writer.addEntity({
          type: 'IMAGE',
          layer: plan.rasterLayer as string,
          imageDef: defHandle,
          // DXF places a raster from its lower-left corner, and U/V are the
          // size of *one pixel*, which is what makes rotation 0 exact here.
          // The page is y-down and DXF is y-up, so the *bottom* of the rect is
          // the larger page-pt y.
          insert: { x: X(rect.x), y: Y(rect.y + rect.h) },
          u: { x: uX, y: 0 },
          v: { x: 0, y: vY },
          pixelWidth: result.width,
          pixelHeight: result.height,
        });
        bump1(plan.rasterLayer as string, 'IMAGE');
      }
      opts.onProgress?.(0.7 + (0.3 * (i + 1)) / rasterPlans.length);
    }
  }

  /* ---- 5. annotations ---- */
  // North arrow, scale bar and legend, all on one `ANNOTATIONS` layer so a CAD
  // user can freeze the presentation furniture in a single click. Geometry goes
  // out as LWPOLYLINE / CIRCLE / TEXT; a legend chip whose material is a
  // texture or a sprite becomes an IMAGE, and a flat one a solid HATCH.
  if (opts.annotations !== false) {
    const parts = buildAnnotations(doc, project);
    // Labels included: they are page furniture like the rest, and a CAD user
    // who freezes `ANNOTATIONS` expects the notes to go with it. The halo does
    // not survive — a DXF `TEXT` has no such attribute — which is noted on
    // `AnnotText.halo`.
    const shapes: AnnotShape[] = [
      ...parts.legend,
      ...parts.scaleBar,
      ...parts.north,
      ...parts.labels,
    ];
    if (shapes.length > 0) {
      const annotLayer = names.unique(DXF_ANNOTATION_LAYER, 'ANNOTATIONS_1');
      writer.addLayer({
        name: annotLayer,
        trueColor: parseHexColor(parts.settings.legend.color) ?? 0x2f3630,
        aci: nearestAci(parseHexColor(parts.settings.legend.color) ?? 0x2f3630),
        lineType: 'CONTINUOUS',
        lineWeight: LW_DEFAULT,
      });

      const swatchAssets = await loadSwatchAssets(
        parts.entries.filter((e) => !swatchIsFlat(e)),
        Math.max(2, imageDpi / 72),
      );
      let swatchSeq = 0;

      const poly = (pts: number[], closed: boolean, rgb: number, opacity: number): void => {
        const points: DxfPoint[] = [];
        for (let i = 0; i < pts.length; i += 2) points.push({ x: X(pts[i]), y: Y(pts[i + 1]) });
        if (points.length < 2) return;
        emit({
          type: 'LWPOLYLINE',
          layer: annotLayer,
          points,
          closed,
          trueColor: rgb,
          aci: nearestAci(rgb),
          opacity: clamp01(opacity),
        });
      };
      const solid = (pts: number[], rgb: number, opacity: number): void => {
        const points: DxfPoint[] = [];
        for (let i = 0; i < pts.length; i += 2) points.push({ x: X(pts[i]), y: Y(pts[i + 1]) });
        if (points.length < 3) return;
        emit({
          type: 'HATCH',
          layer: annotLayer,
          loops: [{ points }],
          style: 0,
          trueColor: rgb,
          aci: nearestAci(rgb),
          opacity: clamp01(opacity),
        });
      };
      const rectPts = (x: number, y: number, w: number, h: number): number[] => [
        x, y, x + w, y, x + w, y + h, x, y + h,
      ];

      for (const shape of shapes) {
        throwIfAborted(opts.signal);
        switch (shape.kind) {
          case 'poly': {
            const alpha = shape.alpha ?? 1;
            const fill = parseHexColor(shape.fill ?? null);
            if (fill !== null && shape.closed) solid(shape.points, fill, alpha);
            const stroke = parseHexColor(shape.stroke ?? null);
            if (stroke !== null && (shape.width ?? 0) > 0) {
              poly(shape.points, shape.closed, stroke, alpha);
            } else if (fill !== null && !shape.closed) {
              poly(shape.points, false, fill, alpha);
            }
            break;
          }
          case 'circle': {
            const alpha = shape.alpha ?? 1;
            const rgb =
              parseHexColor(shape.stroke ?? null) ?? parseHexColor(shape.fill ?? null) ?? 0x000000;
            emit({
              type: 'CIRCLE',
              layer: annotLayer,
              cx: X(shape.cx),
              cy: Y(shape.cy),
              r: shape.r * unitsPerPt,
              trueColor: rgb,
              aci: nearestAci(rgb),
              opacity: clamp01(alpha),
            });
            break;
          }
          case 'rect': {
            const alpha = shape.alpha ?? 1;
            const pts = rectPts(shape.x, shape.y, shape.w, shape.h);
            const fill = parseHexColor(shape.fill ?? null);
            if (fill !== null) solid(pts, fill, alpha);
            const stroke = parseHexColor(shape.stroke ?? null);
            if (stroke !== null && (shape.width ?? 0) > 0) poly(pts, true, stroke, alpha);
            break;
          }
          case 'text': {
            const str = shape.text.trim();
            if (str === '') break;
            const rgb = parseHexColor(shape.color) ?? 0x000000;
            // Canvas anchors, DXF baselines: shift along the run's own
            // direction for `align`, and down the page for `baseline`.
            const width = str.length * shape.size * DXF_EM_WIDTH;
            const dx =
              shape.align === 'center' ? -width / 2 : shape.align === 'right' ? -width : 0;
            const dy =
              shape.baseline === 'top'
                ? shape.size * DXF_TEXT_ASCENT
                : shape.baseline === 'middle'
                  ? shape.size * DXF_TEXT_MIDDLE
                  : 0;
            const theta = ((shape.rotation ?? 0) * Math.PI) / 180;
            const cos = Math.cos(theta);
            const sin = Math.sin(theta);
            emit({
              type: 'TEXT',
              layer: annotLayer,
              x: X(shape.x + dx * cos - dy * sin),
              y: Y(shape.y + dx * sin + dy * cos),
              height: Math.max(1e-6, shape.size * unitsPerPt),
              text: str,
              // The page is y-down and DXF is y-up, so a clockwise page
              // rotation is a counter-clockwise DXF one.
              rotation: -(shape.rotation ?? 0),
              trueColor: rgb,
              aci: nearestAci(rgb),
              opacity: clamp01(shape.alpha ?? 1),
            });
            break;
          }
          case 'swatch': {
            const pts = rectPts(shape.x, shape.y, shape.w, shape.h);
            let placed = false;
            if (wantImages && !swatchIsFlat(shape.entry)) {
              const canvas = renderSwatchCanvas(shape, swatchAssets, Math.max(4, imageDpi / 24));
              const blob = canvas ? await canvasToBlobSafe(canvas) : null;
              if (canvas && blob) {
                const name = `${baseName}_legend_${swatchSeq++}.png`;
                images.push({ name, blob, width: canvas.width, height: canvas.height });
                const uX = (shape.w * unitsPerPt) / canvas.width;
                const vY = (shape.h * unitsPerPt) / canvas.height;
                const defHandle = writer.addImageDef(
                  {
                    path: `.\\${name}`,
                    pixelWidth: canvas.width,
                    pixelHeight: canvas.height,
                    unitsPerPixelX: uX,
                    unitsPerPixelY: vY,
                  },
                  `LEGEND_${swatchSeq}`,
                );
                writer.addEntity({
                  type: 'IMAGE',
                  layer: annotLayer,
                  imageDef: defHandle,
                  insert: { x: X(shape.x), y: Y(shape.y + shape.h) },
                  u: { x: uX, y: 0 },
                  v: { x: 0, y: vY },
                  pixelWidth: canvas.width,
                  pixelHeight: canvas.height,
                });
                bump1(annotLayer, 'IMAGE');
                placed = true;
              }
            }
            if (!placed) {
              const rgb = parseHexColor(swatchFallbackColor(shape.entry)) ?? 0x7f7f7f;
              solid(pts, rgb, shape.alpha ?? 1);
            }
            const border = parseHexColor(shape.borderColor) ?? 0x000000;
            poly(pts, true, border, (shape.alpha ?? 1) * 0.55);
            break;
          }
        }
      }
    }
  }

  opts.onProgress?.(1);

  const layerNames: Record<string, string> = {};
  for (const plan of plans) layerNames[plan.layerId] = plan.name;

  return {
    dxf: writer.build(),
    images,
    stats: {
      layers: writer.layerCount,
      entities: writer.entityCount,
      byLayer,
      byLayerType,
      layerTable: writer.layerNames(),
      unitsPerPt,
      layerNames,
    },
  };
}

/**
 * {@link exportDxf} packed into a zip: `<base>.dxf` plus every PNG, side by
 * side so the relative `IMAGEDEF` paths resolve on extraction.
 */
export async function exportDxfZip(
  doc: PlanDocument,
  project: Project,
  opts: DxfExportOptions = {},
): Promise<{ blob: Blob; result: DxfExportResult; filename: string }> {
  const result = await exportDxf(doc, project, opts);
  const base = fileBase(opts.baseName ?? project.name ?? 'plan');
  const { zipSync } = await import('fflate');

  const files: Record<string, Uint8Array> = {
    [`${base}.dxf`]: new TextEncoder().encode(result.dxf),
  };
  for (const image of result.images) {
    files[image.name] = new Uint8Array(await image.blob.arrayBuffer());
  }
  // level 6 is the sweet spot here: a DXF of this size is ~90% whitespace and
  // group codes, so it compresses to a fraction either way, and the PNGs are
  // already deflated.
  const zipped = zipSync(files, { level: 6 });
  return {
    blob: new Blob([zipped as unknown as BlobPart], { type: 'application/zip' }),
    result,
    filename: `${base}-dxf.zip`,
  };
}

/* ------------------------------------------------------------------ */
/* Raster layers                                                       */
/* ------------------------------------------------------------------ */

/**
 * Render one layer to a page-sized transparent PNG using the engine.
 *
 * The renderer has no "draw this layer on nothing" mode — `paintBackground`
 * always lays down an opaque wash — so the layer is drawn twice, once over
 * white and once over black, and the alpha is recovered from the difference:
 * for `C = F + (1-a)·B`, `a = 1 - (C_white - C_black)` and the premultiplied
 * colour is `C_black`. That is exact for every pixel, costs one extra pass, and
 * keeps this file from reaching into engine internals that another agent owns.
 *
 * Returns `null` outside a browser (no canvas), which is what lets the Node
 * harness export the vector half.
 */
export const renderLayerImageWithEngine: LayerImageRenderer = async ({
  doc,
  project,
  layerId,
  dpi,
  signal,
}) => {
  if (typeof OffscreenCanvas === 'undefined' && typeof document === 'undefined') return null;

  const engine = await import('../engine');
  // Crop to what the layer actually covers: `vodotoki` and the site boundary
  // occupy a fraction of the sheet, and this is two full renders per layer.
  const rect = layerExtent(doc, layerId);
  if (rect.w <= 0 || rect.h <= 0) return null;

  let scale = dpi / 72;
  const cap = Math.sqrt(MAX_IMAGE_PX / (rect.w * rect.h));
  if (scale > cap) scale = cap;
  const width = Math.max(1, Math.round(rect.w * scale));
  const height = Math.max(1, Math.round(rect.h * scale));

  const renderer = engine.sharedRenderer(doc);
  renderer.beginJob();
  try {
    const prepared = await renderer.prepare(project, scale, false);
    const only = prepared.layers.filter((l) => l.layerId === layerId);
    if (only.length === 0) return null;
    const sub = { ...prepared, layers: only };
    const geom = {
      scale,
      viewportX: rect.x,
      viewportY: rect.y,
      originX: 0,
      originY: 0,
      width,
      height,
    };

    const white = flatProject(project, '#ffffff');
    const black = flatProject(project, '#000000');
    // Effects reach outside the band they belong to, so each band is rendered
    // with the same margin `renderTiled` uses and the margin is then dropped.
    const padPx = Math.ceil(sub.padPt * scale);
    const rows = Math.max(
      1,
      Math.min(height, Math.max(Math.floor(BAND_BUDGET_PX / width), padPx * MIN_BAND_PAD_MULTIPLE)),
    );
    const out = new Uint8ClampedArray(width * height * 4);

    for (let y0 = 0; y0 < height; y0 += rows) {
      throwIfAborted(signal);
      const y1 = Math.min(height, y0 + rows);
      const top = Math.max(0, y0 - padPx);
      const bottom = Math.min(height, y1 + padPx);
      const bandHeight = bottom - top;
      const bandGeom = { ...geom, originY: top, height: bandHeight };

      const wc = engine.createCanvas(width, bandHeight);
      // `skipAnnotations`: the north arrow / scale bar / legend are written as
      // their own ANNOTATIONS entities, and must not be baked into every layer's
      // raster as well.
      renderer.renderTileInto(wc, white, sub, bandGeom, signal, false, {
        skipAnnotations: true,
      });
      const wdata = context2d(wc).getImageData(0, 0, width, bandHeight);
      // Only the white pass's *pixels* are needed from here on; releasing its
      // backing store before the black canvas exists keeps the band's peak at
      // three buffers rather than four.
      wc.width = 0;
      wc.height = 0;

      const bc = engine.createCanvas(width, bandHeight);
      renderer.renderTileInto(bc, black, sub, bandGeom, signal, false, {
        skipAnnotations: true,
      });
      const bdata = context2d(bc).getImageData(0, 0, width, bandHeight);
      bc.width = 0;
      bc.height = 0;

      recoverAlpha(wdata.data, bdata.data, out, width, y0 - top, y0, y1 - y0);
    }

    // One full-size canvas, once, at the end — the bands are all released by
    // now, so this is the only point at which two page-sized buffers coexist.
    const canvas = engine.createCanvas(width, height);
    context2d(canvas).putImageData(new ImageData(out, width, height), 0, 0);
    const blob = await engine.canvasToBlob(canvas);
    return { blob, width, height, rect };
  } finally {
    renderer.endJob();
  }
};

/**
 * Recover straight (un-premultiplied) RGBA from the white and black passes.
 *
 * `C = F + (1-a)·B`, so the difference between the two backgrounds is
 * `(1-a)·255` on every channel and the black pass is already the premultiplied
 * colour. Reads `count` rows starting at `srcRow` of the band and writes them
 * to `dstRow` of `out`.
 */
function recoverAlpha(
  w: Uint8ClampedArray,
  b: Uint8ClampedArray,
  out: Uint8ClampedArray,
  width: number,
  srcRow: number,
  dstRow: number,
  count: number,
): void {
  const stride = width * 4;
  for (let y = 0; y < count; y++) {
    let i = (srcRow + y) * stride;
    let o = (dstRow + y) * stride;
    for (let x = 0; x < width; x++, i += 4, o += 4) {
      const d = (w[i]! - b[i]! + (w[i + 1]! - b[i + 1]!) + (w[i + 2]! - b[i + 2]!)) / 3;
      const a = 255 - d;
      if (a <= 0.5) {
        out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
        continue;
      }
      const k = 255 / a;
      out[o] = Math.min(255, Math.round(b[i]! * k));
      out[o + 1] = Math.min(255, Math.round(b[i + 1]! * k));
      out[o + 2] = Math.min(255, Math.round(b[i + 2]! * k));
      out[o + 3] = Math.min(255, Math.round(a));
    }
  }
}

/**
 * Page-pt rect a layer's ink can reach: the union of its item bboxes, padded for
 * stroke width and tree sprites, clipped to the page.
 */
function layerExtent(doc: PlanDocument, layerId: string): Rect {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let maxRadius = 0;
  for (const item of doc.items) {
    if (item.layerId !== layerId) continue;
    const b = item.bbox;
    if (b.x < x0) x0 = b.x;
    if (b.y < y0) y0 = b.y;
    if (b.x + b.w > x1) x1 = b.x + b.w;
    if (b.y + b.h > y1) y1 = b.y + b.h;
    if (item.circle && item.circle.r > maxRadius) maxRadius = item.circle.r;
  }
  if (!Number.isFinite(x0)) return { x: 0, y: 0, w: doc.pageSize.width, h: doc.pageSize.height };
  // Sprites are drawn larger than the circle they replace, and layer effects
  // (feather, drop shadow) bleed outwards too.
  const pad = Math.max(8, maxRadius * 2);
  x0 = Math.max(0, x0 - pad);
  y0 = Math.max(0, y0 - pad);
  x1 = Math.min(doc.pageSize.width, x1 + pad);
  y1 = Math.min(doc.pageSize.height, y1 + pad);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** The project with every global effect off, so only the layer lands on the page. */
function flatProject(project: Project, background: string): Project {
  return {
    ...project,
    background: {
      ...project.background,
      mode: 'color',
      color: background,
      opacity: 1,
      vignette: 0,
      grain: 0,
    },
    post: { exposure: 0, contrast: 0, saturation: 0, temperature: 0 },
  };
}

function context2d(canvas: HTMLCanvasElement | OffscreenCanvas): CanvasRenderingContext2D {
  const ctx = (canvas as HTMLCanvasElement).getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('dxf: 2D canvas context unavailable');
  return ctx as CanvasRenderingContext2D;
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function bump(buckets: Map<number, ColorBucket>, rgb: number, widthPt: number): void {
  let bucket = buckets.get(rgb);
  if (!bucket) {
    bucket = { rgb, count: 0, widths: new Map(), layerName: '' };
    buckets.set(rgb, bucket);
  }
  bucket.count++;
  if (widthPt > 0) bucket.widths.set(widthPt, (bucket.widths.get(widthPt) ?? 0) + 1);
}

/** The most-used colour in a census, which is what the base layer carries. */
function dominantColor(buckets: Map<number, ColorBucket>): number {
  let best = 0x000000;
  let bestN = -1;
  for (const bucket of buckets.values()) {
    if (bucket.count > bestN) {
      bestN = bucket.count;
      best = bucket.rgb;
    }
  }
  return best;
}

function sortedBuckets(buckets: Map<number, ColorBucket>): ColorBucket[] {
  return [...buckets.values()].sort((a, b) => b.count - a.count || a.rgb - b.rgb);
}

function dominantWidth(buckets: Map<number, ColorBucket>, rgb: number): number {
  return modal(buckets.get(rgb)?.widths ?? new Map());
}

/** The most common key in a `value -> count` map, or 0. */
function modal(counts: Map<number, number>): number {
  let best = 0;
  let bestN = -1;
  for (const [value, n] of counts) {
    if (n > bestN) {
      bestN = n;
      best = value;
    }
  }
  return best;
}

/** Page pt → a legal `370` lineweight in 1/100 mm. `0` means "hairline". */
function lineWeightFor(widthPt: number, unitsPerPt: number, mmToUnit: number): number {
  if (!(widthPt > 0)) return LW_DEFAULT;
  // Lineweight is a *plotted* width, so the plan scale must come back out of it:
  // a 0.5 pt line on a 1:500 plan still plots at 0.18 mm, not 88 mm.
  const paperMm = (widthPt * unitsPerPt) / mmToUnit;
  return snapLineweight(paperMm * 100);
}

/** `0xRRGGBB` → `rrggbb`. */
function hex6(rgb: number): string {
  return (rgb & 0xffffff).toString(16).padStart(6, '0');
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function isRoundEnough(rx: number, ry: number): boolean {
  const m = Math.max(rx, ry);
  return m > 0 && Math.abs(rx - ry) / m < 0.02;
}

function hasCurves(data: PathData): boolean {
  for (let i = 0, n = data.length; i < n; ) {
    const cmd = data[i++];
    if (cmd === PathCmd.CurveTo || cmd === PathCmd.QuadTo) return true;
    i += cmd === PathCmd.MoveTo || cmd === PathCmd.LineTo ? 2 : cmd === PathCmd.Close ? 0 : 4;
  }
  return false;
}

function toPoints(pts: number[], X: (v: number) => number, Y: (v: number) => number): DxfPoint[] {
  const out: DxfPoint[] = new Array(pts.length >> 1);
  for (let i = 0, j = 0; i < pts.length; i += 2, j++) {
    out[j] = { x: X(pts[i]), y: Y(pts[i + 1]) };
  }
  return out;
}

/**
 * Colour groups for an entity, or nothing when the layer already carries it.
 *
 * Sub-layers mean the common case is BYLAYER — the file stays small and a CAD
 * user can restyle a whole colour class by editing one layer.
 */
function colorOverride(layerName: string, rgb: number, plan: LayerPlan): {
  aci?: number;
  trueColor?: number;
} {
  if (layerColorOf(layerName, rgb, plan) === rgb) return {};
  return { aci: nearestAci(rgb), trueColor: rgb };
}

/** The colour the LAYER table entry named `layerName` was written with. */
function layerColorOf(layerName: string, rgb: number, plan: LayerPlan): number {
  if (layerName === plan.name) return plan.dominant;
  if (layerName === plan.hiddenLayer) return plan.hiddenDominant;
  if (layerName === plan.treeLayer) return plan.treeColor;
  if (layerName === plan.rasterLayer) return plan.dominant;
  // Anything else is a `__<rrggbb>` sub-layer, which carries exactly this colour.
  return rgb;
}

/**
 * Map a style dash array (page pt) onto an LTYPE name, defining one when the
 * pattern is not already in the table.
 */
function linetypeFor(
  writer: DxfWriter,
  dash: readonly number[],
  unitsPerPt: number,
  mmToUnit: number,
): string {
  const clean = dash.filter((d) => Number.isFinite(d) && d >= 0);
  if (clean.length === 0) return 'CONTINUOUS';
  // An odd-length PDF dash array repeats with the roles swapped, so doubling it
  // gives the full on/off cycle DXF wants.
  const cycle = clean.length % 2 === 1 ? [...clean, ...clean] : clean;
  const pattern: number[] = [];
  for (let i = 0; i < cycle.length; i++) {
    const v = cycle[i] * unitsPerPt;
    pattern.push(i % 2 === 0 ? v : -v);
  }
  if (pattern.every((v) => v === 0)) return 'CONTINUOUS';

  const base =
    pattern.length >= 4 ? 'DASHDOT' : Math.abs(pattern[0]) < 0.25 * Math.abs(pattern[1]) ? 'DOT' : 'DASHED';

  for (let n = 0; ; n++) {
    const name = n === 0 ? base : `${base}_${n + 1}`;
    const existing = writer.lineTypePattern(name);
    if (!existing) {
      writer.addLineType({ name, description: describePattern(name, pattern.map((v) => v / mmToUnit)), pattern });
      return name;
    }
    if (samePattern(existing, pattern)) return name;
  }
}

function samePattern(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i] - b[i]) > 1e-6) return false;
  }
  return true;
}

/** The `3` group of an LTYPE — the ASCII preview CAD tools show in their picker. */
function describePattern(name: string, patternMm: readonly number[]): string {
  if (patternMm.length === 0) return 'Solid line';
  const art = patternMm
    .map((v) => (v === 0 ? '.' : v > 0 ? '_'.repeat(Math.max(1, Math.round(Math.abs(v)))) : ' '))
    .join('');
  return `${name} ${art}${art}`;
}

/** A filename-safe slug. */
function fileBase(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug === '' ? 'plan' : slug;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}
