/**
 * Annotations — north arrow, scale bar, legend.
 *
 * The presentation furniture that turns a styled plan into a drawing somebody
 * can read: which way is north, how long is a hundred metres, and what does the
 * sage-green wash mean. It is the **last pass** of a render, drawn after the
 * grade so the chrome stays crisp and un-tinted, and it has to come out at any
 * dpi and in every export.
 *
 * That last requirement is why nothing here paints directly. Everything is
 * first built into a small vector IR — {@link AnnotShape}, a list of polygons,
 * circles, text runs and legend swatches in **page pt** — and only then handed
 * to a consumer:
 *
 * | consumer | what it does with the IR |
 * | --- | --- |
 * | `engine/renderer.ts` | {@link drawAnnotations} paints it on the tile |
 * | `export/pdfExport.ts` | writes it as PDF operators in its own OCG |
 * | `export/dxfExport.ts` | writes it as entities on layer `ANNOTATIONS` |
 *
 * One builder, three back-ends: the legend cannot say one thing on screen and
 * another in the PDF.
 *
 * The one primitive a vector cannot carry is the legend **swatch**, which has
 * to show the layer's *actual* material — a procedural texture, a tree sprite,
 * a dashed stroke. It stays an {@link AnnotSwatch} in the IR and each back-end
 * resolves it: the renderer paints it from the bitmaps the frame already has,
 * the PDF embeds a small raster (or a plain rect when the style is a flat
 * colour), the DXF writes an `IMAGE`.
 */

import { labelBox, labelBoxExit, labelText } from '../core/labels';
import {
  legendEntries,
  metresPerPoint,
  planScale,
  resolveAnnotations,
  resolveStrokeMode,
} from '../core/project';
import type {
  AnnotationSettings,
  LegendEntry,
  LegendSettings,
  NorthArrowSettings,
  PageSize,
  PlanDocument,
  PlanScale,
  Project,
  ScaleBarSettings,
  TextLabel,
  TreeSprite,
} from '../types';

export { legendEntries } from '../core/project';
export type { LegendEntry } from '../types';
import {
  TEXTURE_TILE_PT,
  getTexture,
  getTreeSprites,
  passTextureSeed,
  peekTexture,
  resolveTintMode,
  textureSizeFor,
  tintTexture,
} from './assets';
import { type AnyCanvas, type Ctx2D, createCanvas, get2d, resetCtx } from './canvas';

/* ------------------------------------------------------------------ */
/* Vector IR                                                           */
/* ------------------------------------------------------------------ */

/** Paint attributes shared by the geometric primitives. */
export interface AnnotInk {
  /** `#rrggbb`, or null for no fill. */
  fill?: string | null;
  /** `#rrggbb`, or null for no stroke. */
  stroke?: string | null;
  /** Stroke width in page pt. */
  width?: number;
  /** 0..1, multiplied into both. */
  alpha?: number;
  /** Dash pattern in page pt. */
  dash?: number[];
}

/** Closed or open polyline, `[x0, y0, x1, y1, …]` in page pt. */
export interface AnnotPoly extends AnnotInk {
  kind: 'poly';
  points: number[];
  closed: boolean;
}

export interface AnnotCircle extends AnnotInk {
  kind: 'circle';
  cx: number;
  cy: number;
  r: number;
}

/** Axis-aligned rectangle, optionally with rounded corners. */
export interface AnnotRect extends AnnotInk {
  kind: 'rect';
  x: number;
  y: number;
  w: number;
  h: number;
  radius?: number;
}

export interface AnnotText {
  kind: 'text';
  /** Anchor, page pt. `align` / `baseline` say what it anchors. */
  x: number;
  y: number;
  text: string;
  /** Cap-to-descender em size, page pt. */
  size: number;
  color: string;
  alpha?: number;
  align: 'left' | 'center' | 'right';
  baseline: 'top' | 'middle' | 'alphabetic';
  bold?: boolean;
  /** Degrees clockwise about the anchor. */
  rotation?: number;
  /**
   * Paper-coloured outline drawn behind the glyphs so the run survives a busy
   * ground. `width` is the *visible* halo in page pt — a stroke straddles the
   * glyph outline, so each back-end doubles it.
   *
   * Canvas strokes the text, PDF re-emits the run in text rendering mode 1
   * (stroke only) underneath. DXF has no such thing and drops it; a `TEXT`
   * entity in CAD is not a picture and nobody expects the halo there.
   */
  halo?: { color: string; width: number };
}

/** A legend row's material chip — resolved per back-end. See the file header. */
export interface AnnotSwatch {
  kind: 'swatch';
  x: number;
  y: number;
  w: number;
  h: number;
  entry: LegendEntry;
  /** Hairline drawn round the chip so a white swatch still has an edge. */
  borderColor: string;
  alpha?: number;
}

export type AnnotShape = AnnotPoly | AnnotCircle | AnnotRect | AnnotText | AnnotSwatch;

/** The shapes of one annotation, kept separate so a back-end can group them. */
export interface AnnotationParts {
  north: AnnotShape[];
  scaleBar: AnnotShape[];
  legend: AnnotShape[];
  /** Free text labels, drawn last so they sit on top of the other furniture. */
  labels: AnnotShape[];
  entries: LegendEntry[];
  settings: AnnotationSettings;
  scale: PlanScale;
}

/* ------------------------------------------------------------------ */
/* North arrow                                                         */
/* ------------------------------------------------------------------ */

/**
 * Unit geometry for each arrow style, in a box centred on the origin.
 *
 * Everything lives in `y ∈ [-0.32, 0.5]`: the strip above is reserved for the
 * `N`, so switching style or turning the letter off never moves the symbol.
 */
const NORTH_LABEL_Y = -0.41;
const NORTH_LABEL_SIZE = 0.17;

interface UnitShape {
  points: number[];
  closed: boolean;
  /** `'ink'` = the north colour, `'face'` = the accent, `'line'` = stroke only. */
  paint: 'ink' | 'face' | 'line';
  width?: number;
}

interface UnitCircle {
  r: number;
  paint: 'ink' | 'face' | 'line';
  width?: number;
  /** Drawn after the polygons — a needle's hub sits *on* the two halves. */
  over?: boolean;
}

function northUnitShapes(style: NorthArrowSettings['style']): {
  polys: UnitShape[];
  circles: UnitCircle[];
} {
  switch (style) {
    case 'compass':
      return {
        polys: [
          // Cardinal ticks, drawn as four thin spokes.
          { points: [0, -0.34, 0, -0.24], closed: false, paint: 'line', width: 0.02 },
          { points: [0, 0.34, 0, 0.24], closed: false, paint: 'line', width: 0.02 },
          { points: [-0.34, 0.09, -0.24, 0.09], closed: false, paint: 'line', width: 0.02 },
          { points: [0.34, 0.09, 0.24, 0.09], closed: false, paint: 'line', width: 0.02 },
          { points: [0, -0.3, 0.1, 0.09, 0, -0.02, -0.1, 0.09], closed: true, paint: 'ink' },
        ],
        circles: [{ r: 0.34, paint: 'face', width: 0.022 }],
      };
    case 'triangle':
      return {
        polys: [{ points: [0, -0.32, 0.19, 0.44, 0, 0.24, -0.19, 0.44], closed: true, paint: 'ink' }],
        circles: [],
      };
    case 'arrow':
      return {
        polys: [
          { points: [0, 0.46, 0, -0.12], closed: false, paint: 'line', width: 0.055 },
          { points: [0, -0.3, 0.13, -0.02, -0.13, -0.02], closed: true, paint: 'ink' },
        ],
        circles: [],
      };
    case 'star':
      return {
        polys: [
          // The three unfilled points of a four-point rose…
          { points: [0.4, 0.09, 0.07, 0.16, 0, 0.09, 0.07, 0.02], closed: true, paint: 'face', width: 0.016 },
          { points: [-0.4, 0.09, -0.07, 0.16, 0, 0.09, -0.07, 0.02], closed: true, paint: 'face', width: 0.016 },
          { points: [0, 0.46, 0.07, 0.16, 0, 0.09, -0.07, 0.16], closed: true, paint: 'face', width: 0.016 },
          // …and the filled north one.
          { points: [0, -0.3, 0.07, 0.02, 0, 0.09, -0.07, 0.02], closed: true, paint: 'ink' },
        ],
        circles: [],
      };
    case 'needle':
    default:
      return {
        polys: [
          { points: [0, 0.44, 0.12, 0.06, 0, 0.14, -0.12, 0.06], closed: true, paint: 'face', width: 0.018 },
          { points: [0, -0.3, 0.12, 0.06, 0, -0.02, -0.12, 0.06], closed: true, paint: 'ink' },
        ],
        circles: [{ r: 0.075, paint: 'face', width: 0.018, over: true }],
      };
  }
}

/** North-arrow shapes in page pt, rotated and placed. */
export function northArrowShapes(settings: NorthArrowSettings): AnnotShape[] {
  if (!settings.enabled || settings.size <= 0) return [];
  const H = settings.size;
  const theta = (settings.rotation * Math.PI) / 180;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  // Page space is y-down, so the textbook rotation matrix turns clockwise —
  // which is what "rotate the arrow 30°" means to anybody looking at a plan.
  const put = (ux: number, uy: number): [number, number] => [
    settings.x + (ux * cos - uy * sin) * H,
    settings.y + (ux * sin + uy * cos) * H,
  ];
  const ink = settings.color;
  const face = settings.accent;
  const alpha = settings.opacity;
  const paintOf = (p: 'ink' | 'face' | 'line'): AnnotInk =>
    p === 'ink'
      ? { fill: ink, stroke: null, alpha }
      : p === 'face'
        ? { fill: face, stroke: ink, alpha }
        : { fill: null, stroke: ink, alpha };

  const { polys, circles } = northUnitShapes(settings.style);
  const out: AnnotShape[] = [];
  const circleShape = (c: UnitCircle): AnnotShape => {
    const [cx, cy] = put(0, 0);
    return {
      kind: 'circle',
      cx,
      cy,
      r: c.r * H,
      ...paintOf(c.paint),
      width: (c.width ?? 0.018) * H,
    };
  };
  for (const c of circles) if (!c.over) out.push(circleShape(c));
  for (const poly of polys) {
    const pts: number[] = [];
    for (let i = 0; i < poly.points.length; i += 2) {
      const [x, y] = put(poly.points[i], poly.points[i + 1]);
      pts.push(x, y);
    }
    out.push({
      kind: 'poly',
      points: pts,
      closed: poly.closed,
      ...paintOf(poly.paint),
      width: (poly.width ?? 0.014) * H,
    });
  }
  for (const c of circles) if (c.over) out.push(circleShape(c));
  if (settings.label.trim() !== '') {
    const [lx, ly] = put(0, NORTH_LABEL_Y);
    out.push({
      kind: 'text',
      x: lx,
      y: ly,
      text: settings.label,
      size: NORTH_LABEL_SIZE * H,
      color: ink,
      alpha,
      align: 'center',
      baseline: 'middle',
      bold: true,
      rotation: settings.rotation,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Scale bar                                                           */
/* ------------------------------------------------------------------ */

export interface ScaleBarPlan {
  /** Ground metres one segment covers. */
  stepMetres: number;
  /** Ground metres the whole bar covers. */
  metres: number;
  /** Bar length, page pt. */
  lengthPt: number;
  segments: number;
}

/** 1, 2, 5, 10, 20, 50, … — the largest such value at or below `v`. */
function niceBelow(v: number): number {
  if (!(v > 0)) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(v)));
  const m = v / pow;
  const step = m >= 5 ? 5 : m >= 2 ? 2 : 1;
  return step * pow;
}

/** Round a metre value for a label: no decimals unless it needs them. */
export function formatMetres(v: number): string {
  if (v >= 10) return String(Math.round(v));
  if (v >= 1) return (Math.round(v * 10) / 10).toString();
  return (Math.round(v * 100) / 100).toString();
}

/**
 * How long the bar actually gets.
 *
 * `length` is a *target*: a bar that says "83.7 m" is useless, so the segment
 * step is snapped down to a round ground distance and the bar is however long
 * that makes it. Snapping the step rather than the total is what keeps every
 * tick label round as well.
 */
export function planScaleBar(settings: ScaleBarSettings, scale: PlanScale): ScaleBarPlan {
  const segments = Math.max(1, Math.round(settings.segments));
  const mPerPt = metresPerPoint(scale);
  const target = Math.max(1, settings.length) * mPerPt;
  const stepMetres = niceBelow(target / segments);
  const metres = stepMetres * segments;
  return { stepMetres, metres, lengthPt: metres / mPerPt, segments };
}

export function scaleBarShapes(settings: ScaleBarSettings, scale: PlanScale): AnnotShape[] {
  if (!settings.enabled) return [];
  const plan = planScaleBar(settings, scale);
  const { x, y } = settings;
  const h = Math.max(0.5, settings.height);
  const seg = plan.lengthPt / plan.segments;
  const alpha = settings.opacity;
  const out: AnnotShape[] = [];

  if (settings.showRatio) {
    out.push({
      kind: 'text',
      x,
      y: y - settings.fontSize * 0.55,
      text: `M 1:${Math.round(scale.denominator)}`,
      size: settings.fontSize * 1.05,
      color: settings.color,
      alpha,
      align: 'left',
      baseline: 'alphabetic',
      bold: true,
    });
  }

  for (let i = 0; i < plan.segments; i++) {
    out.push({
      kind: 'rect',
      x: x + i * seg,
      y,
      w: seg,
      h,
      fill: i % 2 === 0 ? settings.color : settings.altColor,
      stroke: settings.color,
      width: Math.max(0.25, h * 0.08),
      alpha,
    });
  }

  // Every boundary is labelled while the labels cannot collide; past six
  // segments only every other one is, which is what a printed bar does.
  const stride = plan.segments > 6 ? 2 : 1;
  const labelY = y + h + settings.fontSize * 1.05;
  for (let i = 0; i <= plan.segments; i += stride) {
    const last = i === plan.segments;
    out.push({
      kind: 'text',
      x: x + i * seg,
      y: labelY,
      text: last
        ? `${formatMetres(plan.metres)} m`
        : formatMetres(i * plan.stepMetres),
      size: settings.fontSize,
      color: settings.color,
      alpha,
      align: last ? 'left' : 'center',
      baseline: 'alphabetic',
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Legend                                                              */
/* ------------------------------------------------------------------ */

export interface LegendBox {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Rows per column, after the column split. */
  rows: number;
  /** Entries that actually fit and are drawn. */
  visible: number;
  /** Entries dropped because the card would have run off the sheet. */
  truncated: number;
}

/**
 * The card rectangle a legend occupies, page pt.
 *
 * When `page` is given the card is **kept on the sheet**. Font size, row height
 * and column width are all live sliders whose upper bounds are a fraction of
 * the page, so a legend with seventeen rows at 40 pt is a card several times
 * taller than the drawing — it used to run straight off the bottom edge, taking
 * most of its own rows with it and leaving no hint that anything was missing.
 * So: the origin is pulled back until the card fits (never past the top-left
 * margin), and if it still does not fit, the row count is cut to what the sheet
 * can hold and the overflow is reported as {@link LegendBox.truncated} — which
 * {@link legendShapes} prints as a `+N more` line rather than silently dropping.
 *
 * Without `page` the behaviour is exactly what it was, so a caller that only
 * wants the un-clamped size (the inspector's "card 260 × 190 pt" note) gets it.
 */
export function legendBox(
  settings: LegendSettings,
  entryCount: number,
  page?: PageSize,
): LegendBox {
  const columns = Math.max(1, Math.round(settings.columns));
  const pad = settings.card.enabled ? settings.card.padding : 0;
  const titleH = settings.title.trim() === '' ? 0 : settings.fontSize * 2;
  const rowHeight = Math.max(1e-3, settings.rowHeight);
  const w = columns * settings.columnWidth + pad * 2;

  let rows = Math.max(1, Math.ceil(entryCount / columns));
  let visible = entryCount;
  let truncated = 0;
  let x = settings.x;
  let y = settings.y;

  if (page && page.width > 0 && page.height > 0) {
    // A "+N more" line needs a row of its own once anything is dropped.
    const chrome = titleH + pad * 2;
    const maxRows = Math.max(1, Math.floor((page.height - chrome) / rowHeight));
    if (rows > maxRows) {
      rows = Math.max(1, maxRows - 1);
      visible = Math.min(entryCount, rows * columns);
      truncated = entryCount - visible;
    }
    const h = titleH + (rows + (truncated > 0 ? 1 : 0)) * rowHeight + pad * 2;
    x = Math.max(0, Math.min(x, page.width - w));
    y = Math.max(0, Math.min(y, page.height - h));
  }

  return {
    x,
    y,
    w,
    h: titleH + (rows + (truncated > 0 ? 1 : 0)) * rowHeight + pad * 2,
    rows,
    visible,
    truncated,
  };
}

/**
 * Average glyph width as a fraction of the em, for Helvetica-ish sans text.
 *
 * The IR is shared by three back-ends — canvas, pdf-lib and DXF — and only one
 * of them can measure a string. Truncation therefore has to be decided from an
 * estimate, or the legend would wrap differently in the PDF than on screen.
 * 0.58 is a deliberate over-estimate: erring wide clips a character early
 * rather than letting a long CAD layer name run off the card.
 */
const EM_WIDTH = 0.58;

/** `KN_SLO_STAVBE__ExportFeature` in a 210 pt column → `KN_SLO_STAVBE__Ex…`. */
export function fitLabel(text: string, maxWidthPt: number, fontSize: number): string {
  if (maxWidthPt <= 0 || fontSize <= 0) return text;
  const perChar = fontSize * EM_WIDTH;
  const max = Math.floor(maxWidthPt / perChar);
  if (max >= text.length) return text;
  if (max <= 1) return '…';
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

export function legendShapes(
  settings: LegendSettings,
  entries: readonly LegendEntry[],
  page?: PageSize,
): AnnotShape[] {
  if (!settings.enabled || entries.length === 0) return [];
  const box = legendBox(settings, entries.length, page);
  const pad = settings.card.enabled ? settings.card.padding : 0;
  const alpha = settings.opacity;
  const out: AnnotShape[] = [];

  if (settings.card.enabled) {
    out.push({
      kind: 'rect',
      x: box.x,
      y: box.y,
      w: box.w,
      h: box.h,
      radius: settings.card.radius,
      fill: settings.card.color,
      stroke: settings.card.borderWidth > 0 ? settings.card.borderColor : null,
      width: settings.card.borderWidth,
      alpha: settings.card.opacity,
    });
  }

  const contentX = box.x + pad;
  let contentY = box.y + pad;
  if (settings.title.trim() !== '') {
    out.push({
      kind: 'text',
      x: contentX,
      y: contentY + settings.fontSize * 1.05,
      text: settings.title,
      size: settings.fontSize * 1.2,
      color: settings.color,
      alpha,
      align: 'left',
      baseline: 'alphabetic',
      bold: true,
    });
    contentY += settings.fontSize * 2;
  }

  const gap = settings.fontSize * 0.6;
  const labelWidth = settings.columnWidth - settings.swatchWidth - gap - settings.fontSize * 0.3;
  entries.slice(0, box.visible).forEach((entry, i) => {
    const col = Math.floor(i / box.rows);
    const row = i % box.rows;
    const sx = contentX + col * settings.columnWidth;
    const sy = contentY + row * settings.rowHeight;
    out.push({
      kind: 'swatch',
      x: sx,
      y: sy + (settings.rowHeight - settings.swatchHeight) / 2,
      w: settings.swatchWidth,
      h: settings.swatchHeight,
      entry,
      borderColor: settings.color,
      alpha,
    });
    out.push({
      kind: 'text',
      x: sx + settings.swatchWidth + gap,
      y: sy + settings.rowHeight / 2,
      text: fitLabel(entry.label, labelWidth, settings.fontSize),
      size: settings.fontSize,
      color: settings.color,
      alpha,
      align: 'left',
      baseline: 'middle',
    });
  });
  if (box.truncated > 0) {
    out.push({
      kind: 'text',
      x: contentX,
      y: contentY + box.rows * settings.rowHeight + settings.rowHeight / 2,
      text: `+${box.truncated} more`,
      size: settings.fontSize,
      color: settings.color,
      alpha: alpha * 0.7,
      align: 'left',
      baseline: 'middle',
    });
  }
  return out;
}


/* ------------------------------------------------------------------ */
/* Text labels                                                         */
/* ------------------------------------------------------------------ */

/**
 * One user-placed label as vector IR: the leader (halo pass, ink pass, head),
 * then the text itself.
 *
 * Everything is a primitive the three back-ends already know, which is the
 * whole reason labels live in the annotation system: the leader is an
 * {@link AnnotPoly}, the arrowhead a closed filled one, the dot an
 * {@link AnnotCircle}, and the run an {@link AnnotText} carrying its halo. No
 * exporter grew a special case.
 *
 * `haloColor` is the sheet's background colour, so the halo reads as paper
 * showing through rather than as an outline drawn round the glyphs.
 */
export function labelShapes(
  labels: readonly TextLabel[],
  haloColor = '#ffffff',
): AnnotShape[] {
  const out: AnnotShape[] = [];
  for (const a of labels) {
    if (!Number.isFinite(a.x) || !Number.isFinite(a.y)) continue;
    const alpha = Math.max(0, Math.min(1, a.opacity));
    if (alpha <= 0) continue;
    const halo = Math.max(0, a.halo);
    const size = Math.max(0.5, a.fontSize);
    const box = labelBox(a);

    // Leader first: it runs *under* the text, so the halo cuts it back cleanly
    // at the label's edge.
    if (a.leader && Number.isFinite(a.leader.x) && Number.isFinite(a.leader.y)) {
      const start = labelBoxExit(box, a.leader.x, a.leader.y);
      // `null` = the target sits inside the label; there is nothing to point at.
      if (start) {
        const width = Math.max(size * 0.075, 0.4);
        const head = Math.max(size * 0.55, 1);
        const dx = a.leader.x - start.x;
        const dy = a.leader.y - start.y;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        // The tail stops short of the tip so the line does not poke out of the
        // arrowhead.
        const tipBack = a.leaderStyle === 'arrow' ? head * 0.9 : 0;
        const points = [start.x, start.y, a.leader.x - ux * tipBack, a.leader.y - uy * tipBack];
        if (halo > 0) {
          out.push({
            kind: 'poly',
            points,
            closed: false,
            fill: null,
            stroke: haloColor,
            width: width + halo * 2,
            alpha,
          });
        }
        out.push({
          kind: 'poly',
          points,
          closed: false,
          fill: null,
          stroke: a.color,
          width,
          alpha,
        });
        if (a.leaderStyle === 'arrow') {
          const wing = head * 0.42;
          out.push({
            kind: 'poly',
            points: [
              a.leader.x,
              a.leader.y,
              a.leader.x - ux * head - uy * wing,
              a.leader.y - uy * head + ux * wing,
              a.leader.x - ux * head + uy * wing,
              a.leader.y - uy * head - ux * wing,
            ],
            closed: true,
            fill: a.color,
            stroke: halo > 0 ? haloColor : null,
            width: halo * 2,
            alpha,
          });
        } else if (a.leaderStyle === 'dot') {
          out.push({
            kind: 'circle',
            cx: a.leader.x,
            cy: a.leader.y,
            r: Math.max(size * 0.18, 0.4),
            fill: a.color,
            stroke: halo > 0 ? haloColor : null,
            width: halo * 2,
            alpha,
          });
        }
      }
    }

    const text = labelText(a);
    if (text === '') continue;
    out.push({
      kind: 'text',
      x: a.x,
      y: a.y,
      text,
      size,
      color: a.color,
      alpha,
      align: a.align,
      baseline: 'middle',
      bold: a.bold,
      halo: halo > 0 ? { color: haloColor, width: halo } : undefined,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* The whole set                                                       */
/* ------------------------------------------------------------------ */

/** Every annotation of a project, as vector IR in page pt. */
export function buildAnnotations(doc: PlanDocument, project: Project): AnnotationParts {
  const settings = resolveAnnotations(project, doc.pageSize);
  const scale = planScale(project);
  const entries = settings.legend.enabled ? legendEntries(doc, project) : [];
  return {
    north: northArrowShapes(settings.north),
    scaleBar: scaleBarShapes(settings.scaleBar, scale),
    legend: legendShapes(settings.legend, entries, doc.pageSize),
    // The halo is the paper showing through, so it takes the sheet's own
    // background colour — a white halo on the night preset would read as an
    // outline round every label.
    labels: labelShapes(settings.labels, project.background.color),
    entries,
    settings,
    scale,
  };
}

/** All four, flattened in draw order. */
export function annotationShapes(doc: PlanDocument, project: Project): AnnotShape[] {
  const parts = buildAnnotations(doc, project);
  return [...parts.legend, ...parts.scaleBar, ...parts.north, ...parts.labels];
}

/** True when the project draws no annotations at all — the usual case. */
export function hasAnnotations(project: Project, doc: PlanDocument): boolean {
  const a = resolveAnnotations(project, doc.pageSize);
  return a.north.enabled || a.scaleBar.enabled || a.legend.enabled || a.labels.length > 0;
}

/* ------------------------------------------------------------------ */
/* Swatch assets                                                       */
/* ------------------------------------------------------------------ */

/**
 * A texture tile for a chip, and whether `fill.tint` is already in its pixels.
 *
 * The two suppliers below arrive at a tile by different routes — the renderer
 * hands over the pass's own, which it tinted before painting with it; the
 * exporters pull one out of the asset cache. Saying which is which is what
 * stops {@link drawSwatch} tinting one of them twice.
 */
export interface SwatchTexture {
  bitmap: ImageBitmap;
  /** True when `fill.tint` has already been applied to `bitmap`. */
  tinted: boolean;
}

/**
 * Where a swatch gets its texture / sprite art.
 *
 * The renderer already holds both for every pass it just painted, so on screen
 * a swatch costs nothing; the exporters ask the engine cache for them instead.
 * Both routes must land on the *same* tile: a chip is a sample of the area it
 * names, so it wants that pass's noise instance at that pass's tint, not a
 * lookalike.
 */
export interface SwatchAssets {
  texture(entry: LegendEntry): SwatchTexture | null;
  sprite(entry: LegendEntry): TreeSprite | null;
}

export const EMPTY_SWATCH_ASSETS: SwatchAssets = {
  texture: () => null,
  sprite: () => null,
};

/**
 * Build a resolver over already-prepared per-pass assets, keyed by pass key.
 *
 * `LayerPrep.texture` is the tile the pass was painted with, `fill.tint`
 * included — hence `tinted: true`.
 */
export function swatchAssetsFromPasses(
  passes: readonly { key: string; texture: ImageBitmap | null; sprites: readonly TreeSprite[] }[],
): SwatchAssets {
  const byKey = new Map(passes.map((p) => [p.key, p]));
  return {
    texture: (entry) => {
      const bitmap = byKey.get(entry.key)?.texture;
      return bitmap ? { bitmap, tinted: true } : null;
    },
    sprite: (entry) => byKey.get(entry.key)?.sprites[0] ?? null,
  };
}

/**
 * Fetch the art the given entries need straight from the engine's asset cache.
 *
 * Used by the exporters, which have no `Prepared` to borrow from. Textures are
 * requested at a swatch-sized resolution — a legend chip is 35 pt across, so a
 * 2048² ground tile would be a 16 MB detour for 40 pixels of visible pattern.
 *
 * The *recipe* has to match what the plan was painted with, though, or the
 * exported legend stops agreeing with the exported drawing (and with the
 * legend on screen). That means this pass's seed, via
 * {@link passTextureSeed} — a fixed `seed: 1` here was a different noise
 * instance — and `fill.tint` applied here rather than left to `drawSwatch`'s
 * flat overlay, which is a different operation from the palette re-tint the
 * renderer uses. `entry.key` is the pass key, which is exactly what both
 * resolvers key on.
 */
export async function loadSwatchAssets(
  entries: readonly LegendEntry[],
  pxPerPt = 4,
): Promise<SwatchAssets> {
  const textures = new Map<string, SwatchTexture>();
  const sprites = new Map<string, TreeSprite>();
  for (const entry of entries) {
    const style = entry.style;
    if (style.fill.mode === 'texture') {
      const req = {
        kind: style.fill.textureId,
        seed: passTextureSeed(entry.key),
        size: textureSizeFor(pxPerPt, style.fill.scale),
      };
      try {
        const base = peekTexture(req) ?? (await getTexture(req));
        // Cheap at chip resolution: `size` here is a few hundred px a side, not
        // the 2048² the plan itself is painted with.
        const bitmap =
          style.fill.tint > 0
            ? await tintTexture(base, style.fill.color, style.fill.tint, resolveTintMode(style.fill))
            : base;
        textures.set(entry.key, { bitmap, tinted: true });
      } catch {
        /* a missing texture must not lose the legend */
      }
    }
    if (style.symbols.mode !== 'none') {
      try {
        const set = await getTreeSprites({
          set: style.symbols.spriteSet,
          seed: style.symbols.seed,
          size: 128,
          count: 4,
        });
        if (set[0]) sprites.set(entry.key, set[0]);
      } catch {
        /* ditto */
      }
    }
  }
  return {
    texture: (entry) => textures.get(entry.key) ?? null,
    sprite: (entry) => sprites.get(entry.key) ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* Canvas back-end                                                     */
/* ------------------------------------------------------------------ */

const FONT_STACK = 'ui-sans-serif, system-ui, "Helvetica Neue", Arial, sans-serif';

export interface DrawAnnotationsOptions {
  /** Page pt → device px. */
  scale: number;
  /** Page-pt coordinate at the top-left of the output. */
  viewportX: number;
  viewportY: number;
  /** Device offset of this canvas's origin within the full output. */
  originX: number;
  originY: number;
  assets?: SwatchAssets;
}

/**
 * Paint the annotations onto a tile.
 *
 * Sets its own page transform from `opts`, so a tiled export lands every shape
 * in the same page position as an untiled render — the annotations are page
 * furniture, not screen furniture, and must not drift between tiles.
 */
export function drawAnnotations(
  ctx: Ctx2D,
  shapes: readonly AnnotShape[],
  opts: DrawAnnotationsOptions,
): void {
  if (shapes.length === 0) return;
  const assets = opts.assets ?? EMPTY_SWATCH_ASSETS;
  ctx.save();
  ctx.setTransform(
    opts.scale,
    0,
    0,
    opts.scale,
    -opts.viewportX * opts.scale - opts.originX,
    -opts.viewportY * opts.scale - opts.originY,
  );
  ctx.lineJoin = 'round';
  ctx.lineCap = 'butt';
  for (const shape of shapes) drawShape(ctx, shape, assets);
  ctx.restore();
}

function drawShape(ctx: Ctx2D, shape: AnnotShape, assets: SwatchAssets): void {
  switch (shape.kind) {
    case 'poly': {
      if (shape.points.length < 4) return;
      ctx.beginPath();
      ctx.moveTo(shape.points[0], shape.points[1]);
      for (let i = 2; i < shape.points.length; i += 2) {
        ctx.lineTo(shape.points[i], shape.points[i + 1]);
      }
      if (shape.closed) ctx.closePath();
      paintPath(ctx, shape);
      return;
    }
    case 'circle': {
      ctx.beginPath();
      ctx.arc(shape.cx, shape.cy, Math.max(1e-4, shape.r), 0, Math.PI * 2);
      paintPath(ctx, shape);
      return;
    }
    case 'rect': {
      ctx.beginPath();
      roundRect(ctx, shape.x, shape.y, shape.w, shape.h, shape.radius ?? 0);
      paintPath(ctx, shape);
      return;
    }
    case 'text': {
      ctx.save();
      ctx.globalAlpha = shape.alpha ?? 1;
      ctx.fillStyle = shape.color;
      ctx.font = `${shape.bold ? '600 ' : ''}${shape.size}px ${FONT_STACK}`;
      ctx.textAlign = shape.align;
      ctx.textBaseline = shape.baseline;
      if (shape.rotation) {
        ctx.translate(shape.x, shape.y);
        ctx.rotate((shape.rotation * Math.PI) / 180);
      }
      const tx = shape.rotation ? 0 : shape.x;
      const ty = shape.rotation ? 0 : shape.y;
      if (shape.halo && shape.halo.width > 0) {
        ctx.strokeStyle = shape.halo.color;
        // A stroke straddles the glyph outline, so half of it is eaten by the
        // fill — double the width to get `width` pt of visible paper.
        ctx.lineWidth = shape.halo.width * 2;
        ctx.lineJoin = 'round';
        ctx.strokeText(shape.text, tx, ty);
      }
      ctx.fillText(shape.text, tx, ty);
      ctx.restore();
      return;
    }
    case 'swatch':
      drawSwatch(ctx, shape, assets);
  }
}

function paintPath(ctx: Ctx2D, ink: AnnotInk): void {
  ctx.save();
  ctx.globalAlpha = ink.alpha ?? 1;
  if (ink.fill) {
    ctx.fillStyle = ink.fill;
    ctx.fill();
  }
  if (ink.stroke && (ink.width ?? 0) > 0) {
    ctx.strokeStyle = ink.stroke;
    ctx.lineWidth = ink.width ?? 0.5;
    if (ink.dash && ink.dash.length > 0) ctx.setLineDash(ink.dash);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.restore();
}

function roundRect(ctx: Ctx2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.max(0, Math.min(r, Math.min(w, h) / 2));
  if (radius === 0) {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * A legend chip painted with the entry's *actual* material.
 *
 * The point of a legend is that the chip and the thing it names are the same
 * colour — so this walks the same style the renderer does: the flat fill or a
 * crop of the very texture tile the plan is painted with, at the same page-pt
 * scale, then the tint, then a canopy sprite for a symbol layer, then the
 * layer's own stroke (as an outline, or as a line across the chip when the
 * layer is stroke-only, which is how a contour layer should read).
 */
export function drawSwatch(ctx: Ctx2D, swatch: AnnotSwatch, assets: SwatchAssets): void {
  const { x, y, w, h } = swatch;
  const style = swatch.entry.style;
  const fill = style.fill;
  ctx.save();
  ctx.globalAlpha = swatch.alpha ?? 1;

  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.save();
  ctx.clip();
  // A translucent wash reads the way it does over paper — but a stroke-only
  // layer (contours at 40% warm grey) would be invisible on white, so those get
  // a faint neutral ground instead, which is roughly what they sit on.
  ctx.fillStyle =
    fill.mode === 'none' && style.stroke.enabled && style.symbols.mode === 'none'
      ? '#efeee9'
      : '#ffffff';
  ctx.fillRect(x, y, w, h);

  if (fill.mode === 'color') {
    ctx.globalAlpha = (swatch.alpha ?? 1) * fill.opacity;
    ctx.fillStyle = fill.color;
    ctx.fillRect(x, y, w, h);
  } else if (fill.mode === 'texture') {
    const texture = assets.texture(swatch.entry);
    ctx.globalAlpha = (swatch.alpha ?? 1) * fill.opacity;
    if (texture) {
      const bitmap = texture.bitmap;
      // One tile covers TEXTURE_TILE_PT × scale page pt, so the chip shows the
      // pattern at exactly the size it has on the plan.
      const tilePt = Math.max(1, TEXTURE_TILE_PT * Math.max(0.05, fill.scale));
      const sw = Math.min(bitmap.width, Math.max(2, (w / tilePt) * bitmap.width));
      const sh = Math.min(bitmap.height, Math.max(2, (h / tilePt) * bitmap.height));
      ctx.drawImage(bitmap, 0, 0, sw, sh, x, y, w, h);
      // Only for a tile that has not been through `fill.tint` already. Both
      // suppliers now hand over a tinted one; this stays for anything that
      // supplies a raw tile, and applying it on top of a tinted tile is what
      // made the on-screen chip a different colour from the exported one.
      if (!texture.tinted && fill.tint > 0) {
        ctx.globalAlpha = (swatch.alpha ?? 1) * fill.opacity * fill.tint;
        ctx.fillStyle = fill.color;
        ctx.fillRect(x, y, w, h);
      }
    } else {
      ctx.fillStyle = fill.color;
      ctx.fillRect(x, y, w, h);
    }
  }

  if (style.symbols.mode !== 'none') {
    const sprite = assets.sprite(swatch.entry);
    if (sprite) {
      const size = Math.min(w, h) * 1.05;
      ctx.globalAlpha = swatch.alpha ?? 1;
      ctx.drawImage(sprite.canopy, x + (w - size) / 2, y + (h - size) / 2, size, size);
    }
  }
  ctx.restore(); // clip

  if (style.stroke.enabled) {
    const strokeColor =
      resolveStrokeMode(style.stroke) === 'color' ? style.stroke.color : '#4a4a4a';
    ctx.globalAlpha = (swatch.alpha ?? 1) * style.stroke.opacity;
    ctx.strokeStyle = strokeColor;
    if (style.stroke.dash.length > 0) ctx.setLineDash(style.stroke.dash);
    if (fill.mode === 'none' && style.symbols.mode === 'none') {
      // Stroke-only layer (contours, paths): a line across the chip says more
      // than an empty box with a border.
      ctx.lineWidth = Math.max(h * 0.14, style.stroke.width || h * 0.14);
      ctx.beginPath();
      ctx.moveTo(x, y + h / 2);
      ctx.lineTo(x + w, y + h / 2);
      ctx.stroke();
    } else {
      ctx.lineWidth = Math.max(h * 0.06, style.stroke.width || 0);
      ctx.strokeRect(x, y, w, h);
    }
    ctx.setLineDash([]);
  }

  ctx.globalAlpha = (swatch.alpha ?? 1) * 0.55;
  ctx.strokeStyle = swatch.borderColor;
  ctx.lineWidth = Math.max(0.25, h * 0.04);
  ctx.strokeRect(x, y, w, h);
  ctx.restore();
}

/**
 * One swatch rendered on its own little canvas — what the PDF embeds and what
 * the DXF writes as an `IMAGE`. Returns `null` where there is no canvas at all
 * (the Node export harness), which both exporters fall back from.
 */
export function renderSwatchCanvas(
  swatch: AnnotSwatch,
  assets: SwatchAssets,
  pxPerPt = 8,
): AnyCanvas | null {
  const w = Math.max(2, Math.round(swatch.w * pxPerPt));
  const h = Math.max(2, Math.round(swatch.h * pxPerPt));
  let canvas: AnyCanvas;
  try {
    canvas = createCanvas(w, h);
  } catch {
    return null;
  }
  try {
    const ctx = get2d(canvas);
    resetCtx(ctx);
    ctx.setTransform(pxPerPt, 0, 0, pxPerPt, -swatch.x * pxPerPt, -swatch.y * pxPerPt);
    drawSwatch(ctx, { ...swatch, alpha: 1 }, assets);
    resetCtx(ctx);
    return canvas;
  } catch {
    return null;
  }
}

/**
 * The single colour that stands in for a swatch where no raster is possible.
 * Flat fills are exact; a texture falls back to its tint colour, a stroke-only
 * layer to its stroke colour.
 */
export function swatchFallbackColor(entry: LegendEntry): string {
  const style = entry.style;
  if (style.fill.mode !== 'none') return style.fill.color;
  if (style.stroke.enabled && resolveStrokeMode(style.stroke) === 'color') {
    return style.stroke.color;
  }
  return '#7f7f7f';
}

/** True when a swatch is a flat colour and needs no raster at all. */
export function swatchIsFlat(entry: LegendEntry): boolean {
  const style = entry.style;
  return (
    style.fill.mode !== 'texture' &&
    style.symbols.mode === 'none' &&
    !(style.fill.mode === 'none' && style.stroke.enabled)
  );
}
