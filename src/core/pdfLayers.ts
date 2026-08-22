/**
 * PDF -> PlanDocument extraction.
 *
 * Walks a page's pdf.js operator list, keeping a graphics-state stack, and turns
 * every painting operation into a flat {@link PlanItem}. Optional-content
 * (`/OC /OCn BDC … EMC`) blocks are tracked so each item carries the CAD layer
 * it belongs to.
 *
 * pdf.js >= 5 emits one `OPS.constructPath` per painted path, carrying
 * `[paintOp, [Float32Array], minMax]` where the Float32Array is a
 * `DrawOPS`-encoded path in *user space*. We re-encode it into our own
 * {@link PathData} with the page CTM already baked in, so consumers get
 * page-point, y-down geometry that can be handed straight to `Path2D`.
 */

import { OPS } from '#pdfjs';
import type { PDFDocumentProxy, PDFPageProxy } from '#pdfjs';
import {
  NO_LAYER,
  PathCmd,
  type ItemKind,
  type Matrix,
  type PageSize,
  type PathData,
  type PlanDocument,
  type PlanItem,
  type PlanLayer,
  type Rect,
} from '../types';
import { applyX, applyY, compose, IDENTITY, maxScaleOf, scaleOf } from './matrix';
import { detectCircle, pathBounds } from './path';

/* pdf.js `DrawOPS` — the encoding used inside the constructPath payload. */
const DRAW_MOVE_TO = 0;
const DRAW_LINE_TO = 1;
const DRAW_CURVE_TO = 2;
const DRAW_QUAD_TO = 3;
const DRAW_CLOSE = 4;

/** pdf.js emits this op id for image-mask paths; treat it as a plain fill. */
const OPS_RAW_FILL_PATH = 94;

export interface ExtractOptions {
  /** 1-based page number. Default 1. */
  pageNumber?: number;
  /** Extract text items (bbox + string). Default true. */
  includeText?: boolean;
  /** Run circle detection on filled paths. Default true. */
  detectCircles?: boolean;
  /** Largest canopy radius worth replacing, page pt. Default 400. */
  maxCircleRadius?: number;
}

/* ------------------------------------------------------------------ */
/* Graphics state                                                      */
/* ------------------------------------------------------------------ */

interface GState {
  ctm: Matrix;
  fillColor: string | null;
  strokeColor: string | null;
  fillAlpha: number;
  strokeAlpha: number;
  lineWidth: number;
  dash: number[];
  dashPhase: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  // Text state (PDF keeps most of this in the graphics state).
  charSpacing: number;
  wordSpacing: number;
  hScale: number;
  leading: number;
  fontSize: number;
  fontName: string;
  textRise: number;
  textRenderMode: number;
}

function initialState(ctm: Matrix): GState {
  return {
    ctm,
    fillColor: '#000000',
    strokeColor: '#000000',
    fillAlpha: 1,
    strokeAlpha: 1,
    lineWidth: 1,
    dash: [],
    dashPhase: 0,
    lineCap: 'butt',
    lineJoin: 'miter',
    charSpacing: 0,
    wordSpacing: 0,
    hScale: 1,
    leading: 0,
    fontSize: 0,
    fontName: '',
    textRise: 0,
    textRenderMode: 0,
  };
}

function cloneState(s: GState): GState {
  return { ...s, dash: s.dash.slice() };
}

const LINE_CAPS: CanvasLineCap[] = ['butt', 'round', 'square'];
const LINE_JOINS: CanvasLineJoin[] = ['miter', 'round', 'bevel'];

/* ------------------------------------------------------------------ */
/* Optional-content plumbing                                           */
/* ------------------------------------------------------------------ */

/** The shape pdf.js puts in `beginMarkedContentProps` args[1] for `/OC`. */
type OcData =
  | { type: 'OCG'; id: string }
  | { type: 'OCMD'; id?: string; ids?: string[]; policy?: string | null; expression?: unknown }
  | null;

function ocLayerId(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as OcData;
  if (!d) return null;
  if (d.type === 'OCG' && typeof d.id === 'string') return d.id;
  if (d.type === 'OCMD') {
    if (typeof d.id === 'string') return d.id;
    if (Array.isArray(d.ids) && d.ids.length > 0 && typeof d.ids[0] === 'string') return d.ids[0];
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Path re-encoding                                                    */
/* ------------------------------------------------------------------ */

/**
 * Convert a pdf.js `DrawOPS` buffer into {@link PathData}, applying `m` to every
 * point. Sizes are identical between the two encodings, so we can allocate once.
 */
function encodePath(src: Float32Array, m: Matrix): PathData {
  const out = new Float32Array(src.length);
  let i = 0;
  let o = 0;
  const n = src.length;
  while (i < n) {
    const cmd = src[i++];
    switch (cmd) {
      case DRAW_MOVE_TO:
      case DRAW_LINE_TO: {
        const x = src[i++];
        const y = src[i++];
        out[o++] = cmd === DRAW_MOVE_TO ? PathCmd.MoveTo : PathCmd.LineTo;
        out[o++] = applyX(m, x, y);
        out[o++] = applyY(m, x, y);
        break;
      }
      case DRAW_CURVE_TO: {
        const x1 = src[i++];
        const y1 = src[i++];
        const x2 = src[i++];
        const y2 = src[i++];
        const x = src[i++];
        const y = src[i++];
        out[o++] = PathCmd.CurveTo;
        out[o++] = applyX(m, x1, y1);
        out[o++] = applyY(m, x1, y1);
        out[o++] = applyX(m, x2, y2);
        out[o++] = applyY(m, x2, y2);
        out[o++] = applyX(m, x, y);
        out[o++] = applyY(m, x, y);
        break;
      }
      case DRAW_QUAD_TO: {
        const x1 = src[i++];
        const y1 = src[i++];
        const x = src[i++];
        const y = src[i++];
        out[o++] = PathCmd.QuadTo;
        out[o++] = applyX(m, x1, y1);
        out[o++] = applyY(m, x1, y1);
        out[o++] = applyX(m, x, y);
        out[o++] = applyY(m, x, y);
        break;
      }
      case DRAW_CLOSE:
        out[o++] = PathCmd.Close;
        break;
      default:
        // Unknown draw op — stop rather than desync the stream.
        i = n;
        break;
    }
  }
  return o === out.length ? out : out.subarray(0, o);
}

/** Map a pdf.js paint op onto our item kind + winding rule. */
function paintOpInfo(op: number): { kind: ItemKind; evenOdd: boolean } | null {
  switch (op) {
    case OPS.fill:
    case OPS_RAW_FILL_PATH:
      return { kind: 'fill', evenOdd: false };
    case OPS.eoFill:
      return { kind: 'fill', evenOdd: true };
    case OPS.stroke:
    case OPS.closeStroke:
      return { kind: 'stroke', evenOdd: false };
    case OPS.fillStroke:
    case OPS.closeFillStroke:
      return { kind: 'fillstroke', evenOdd: false };
    case OPS.eoFillStroke:
    case OPS.closeEOFillStroke:
      return { kind: 'fillstroke', evenOdd: true };
    default:
      // OPS.endPath — the path existed only to set a clip, or was discarded.
      return null;
  }
}

/* ------------------------------------------------------------------ */
/* Main extraction                                                     */
/* ------------------------------------------------------------------ */

export async function extractPlanDocument(
  pdf: PDFDocumentProxy,
  options: ExtractOptions = {},
): Promise<PlanDocument> {
  const page = await pdf.getPage(options.pageNumber ?? 1);
  try {
    return await extractPageDocument(pdf, page, options);
  } finally {
    page.cleanup();
  }
}

export async function extractPageDocument(
  pdf: PDFDocumentProxy,
  page: PDFPageProxy,
  options: ExtractOptions = {},
): Promise<PlanDocument> {
  const t0 = now();
  const includeText = options.includeText ?? true;
  const wantCircles = options.detectCircles ?? true;
  const maxCircleRadius = options.maxCircleRadius ?? 400;

  const viewport = page.getViewport({ scale: 1 });
  const base = viewport.transform as unknown as Matrix;
  const pageSize: PageSize = {
    width: viewport.width,
    height: viewport.height,
    rotation: ((page.rotate % 360) + 360) % 360,
  };

  const layerIndex = await readLayers(pdf);
  const layers = layerIndex.layers;
  const layerById = new Map(layers.map((l) => [l.id, l]));

  const opList = await page.getOperatorList();
  const fnArray = opList.fnArray;
  const argsArray = opList.argsArray;

  const items: PlanItem[] = [];
  let skipped = 0;
  let ocBlocks = 0;

  const stack: GState[] = [];
  let gs = initialState(base);

  // Marked-content nesting. `mcIsOc[i]` records whether level i opened a layer.
  const mcIsOc: boolean[] = [];
  const layerStack: string[] = [];

  // Text object state.
  let tm: Matrix = IDENTITY;
  let tlm: Matrix = IDENTITY;

  const currentLayer = (): string =>
    layerStack.length > 0 ? layerStack[layerStack.length - 1] : NO_LAYER;

  for (let i = 0, n = fnArray.length; i < n; i++) {
    const fn = fnArray[i];
    const args = argsArray[i] as unknown[];

    switch (fn) {
      case OPS.save:
        stack.push(cloneState(gs));
        break;

      case OPS.restore: {
        const prev = stack.pop();
        if (prev) gs = prev;
        break;
      }

      case OPS.transform:
        gs.ctm = compose(gs.ctm, args as unknown as Matrix);
        break;

      case OPS.setLineWidth:
        gs.lineWidth = args[0] as number;
        break;

      case OPS.setLineCap:
        gs.lineCap = LINE_CAPS[args[0] as number] ?? 'butt';
        break;

      case OPS.setLineJoin:
        gs.lineJoin = LINE_JOINS[args[0] as number] ?? 'miter';
        break;

      case OPS.setDash:
        gs.dash = Array.isArray(args[0]) ? (args[0] as number[]).slice() : [];
        gs.dashPhase = (args[1] as number) ?? 0;
        break;

      case OPS.setGState:
        applyGState(gs, args[0] as [string, unknown][]);
        break;

      case OPS.setFillRGBColor:
        gs.fillColor = args[0] as string;
        break;

      case OPS.setStrokeRGBColor:
        gs.strokeColor = args[0] as string;
        break;

      case OPS.setFillTransparent:
        gs.fillColor = null;
        break;

      case OPS.setStrokeTransparent:
        gs.strokeColor = null;
        break;

      case OPS.beginMarkedContentProps: {
        const isOc = args[0] === 'OC';
        const id = isOc ? ocLayerId(args[1]) : null;
        if (id !== null) {
          layerStack.push(id);
          mcIsOc.push(true);
          ocBlocks++;
        } else {
          mcIsOc.push(false);
        }
        break;
      }

      case OPS.beginMarkedContent:
        mcIsOc.push(false);
        break;

      case OPS.endMarkedContent:
        if (mcIsOc.pop() === true) layerStack.pop();
        break;

      case OPS.paintFormXObjectBegin: {
        // pdf.js relies on the canvas backend doing an implicit save + transform.
        stack.push(cloneState(gs));
        const m = args[0] as Matrix | null;
        if (m) gs.ctm = compose(gs.ctm, m);
        break;
      }

      case OPS.paintFormXObjectEnd: {
        const prev = stack.pop();
        if (prev) gs = prev;
        break;
      }

      case OPS.constructPath: {
        const paintOp = args[0] as number;
        const payload = args[1] as [Float32Array | null];
        const info = paintOpInfo(paintOp);
        const raw = payload?.[0];
        if (!info || !raw || raw.length === 0) {
          skipped++;
          break;
        }
        const path = encodePath(raw, gs.ctm);
        if (path.length === 0) {
          skipped++;
          break;
        }
        const bbox = pathBounds(path);
        const wantsFill = info.kind !== 'stroke';
        const scale = maxScaleOf(gs.ctm);
        // Canopies show up both as filled blobs and as stroked outlines
        // (CAD splits geometry and hatch across layers), so detect on both.
        const circle =
          wantCircles && bbox.w <= maxCircleRadius * 2.2 && bbox.h <= maxCircleRadius * 2.2
            ? detectCircle(path, { maxRadius: maxCircleRadius })
            : null;
        items.push({
          index: i,
          layerId: currentLayer(),
          kind: info.kind,
          path,
          fillRule: info.evenOdd ? 'evenodd' : 'nonzero',
          fillColor: wantsFill ? gs.fillColor : null,
          strokeColor: info.kind === 'fill' ? null : gs.strokeColor,
          fillAlpha: gs.fillAlpha,
          strokeAlpha: gs.strokeAlpha,
          lineWidth: info.kind === 'fill' ? 0 : gs.lineWidth * scale,
          dash: gs.dash.length ? gs.dash.map((d) => d * scale) : [],
          dashPhase: gs.dashPhase * scale,
          lineCap: gs.lineCap,
          lineJoin: gs.lineJoin,
          bbox,
          isCircleLike: circle !== null,
          circle,
        });
        break;
      }

      /* ---- text ---- */

      case OPS.beginText:
        tm = IDENTITY;
        tlm = IDENTITY;
        break;

      case OPS.endText:
        break;

      case OPS.setFont:
        gs.fontName = String(args[0] ?? '');
        gs.fontSize = args[1] as number;
        break;

      case OPS.setCharSpacing:
        gs.charSpacing = args[0] as number;
        break;

      case OPS.setWordSpacing:
        gs.wordSpacing = args[0] as number;
        break;

      case OPS.setHScale:
        gs.hScale = (args[0] as number) / 100;
        break;

      case OPS.setLeading:
        gs.leading = args[0] as number;
        break;

      case OPS.setTextRise:
        gs.textRise = args[0] as number;
        break;

      case OPS.setTextRenderingMode:
        gs.textRenderMode = args[0] as number;
        break;

      case OPS.setTextMatrix:
        tm = tlm = matrixFrom(args[0]);
        break;

      case OPS.moveText:
        tlm = compose(tlm, [1, 0, 0, 1, args[0] as number, args[1] as number]);
        tm = tlm;
        break;

      case OPS.setLeadingMoveText:
        gs.leading = -(args[1] as number);
        tlm = compose(tlm, [1, 0, 0, 1, args[0] as number, args[1] as number]);
        tm = tlm;
        break;

      case OPS.nextLine:
        tlm = compose(tlm, [1, 0, 0, 1, 0, -gs.leading]);
        tm = tlm;
        break;

      case OPS.showText: {
        const glyphs = args[0] as unknown[];
        const advance = measureGlyphs(glyphs, gs);
        if (includeText && gs.textRenderMode !== 3 && advance.str.trim().length > 0) {
          const item = makeTextItem(i, currentLayer(), gs, tm, advance);
          if (item) items.push(item);
        }
        tm = compose(tm, [1, 0, 0, 1, advance.tx, 0]);
        break;
      }

      /* ---- images ---- */

      case OPS.paintImageXObject:
      case OPS.paintImageXObjectRepeat:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageMaskXObject:
      case OPS.paintImageMaskXObjectGroup:
      case OPS.paintSolidColorImageMask: {
        const img = args[0] as { width?: number; height?: number; objId?: string } | undefined;
        items.push(makeImageItem(i, currentLayer(), gs, img, fn === OPS.paintImageMaskXObject));
        break;
      }

      default:
        break;
    }
  }

  // Attribute counts + make sure a synthetic layer exists for un-tagged content.
  const counts = new Map<string, number>();
  for (const it of items) counts.set(it.layerId, (counts.get(it.layerId) ?? 0) + 1);
  for (const l of layers) l.itemCount = counts.get(l.id) ?? 0;
  if ((counts.get(NO_LAYER) ?? 0) > 0 && !layerById.has(NO_LAYER)) {
    const orphan: PlanLayer = {
      id: NO_LAYER,
      name: '(no layer)',
      visible: true,
      order: layers.length,
      itemCount: counts.get(NO_LAYER) ?? 0,
    };
    layers.push(orphan);
    layerById.set(NO_LAYER, orphan);
  }
  // Any OCG referenced by content but missing from /OCProperties.
  for (const [id, count] of counts) {
    if (layerById.has(id)) continue;
    const extra = layerIndex.makeLayer(id, layers.length);
    extra.itemCount = count;
    layers.push(extra);
    layerById.set(id, extra);
  }

  return {
    pageSize,
    layers,
    items,
    layerById,
    stats: { ocBlocks, opCount: fnArray.length, skipped, ms: now() - t0 },
  };
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function matrixFrom(v: unknown): Matrix {
  const a = v as ArrayLike<number>;
  return [a[0], a[1], a[2], a[3], a[4], a[5]];
}

function applyGState(gs: GState, entries: [string, unknown][] | undefined): void {
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    if (!Array.isArray(entry)) continue;
    const [key, value] = entry;
    switch (key) {
      case 'LW':
        gs.lineWidth = value as number;
        break;
      case 'LC':
        gs.lineCap = LINE_CAPS[value as number] ?? gs.lineCap;
        break;
      case 'LJ':
        gs.lineJoin = LINE_JOINS[value as number] ?? gs.lineJoin;
        break;
      case 'CA':
        gs.strokeAlpha = typeof value === 'number' ? value : gs.strokeAlpha;
        break;
      case 'ca':
        gs.fillAlpha = typeof value === 'number' ? value : gs.fillAlpha;
        break;
      case 'D': {
        const d = value as [number[], number] | undefined;
        if (Array.isArray(d)) {
          gs.dash = Array.isArray(d[0]) ? d[0].slice() : [];
          gs.dashPhase = typeof d[1] === 'number' ? d[1] : 0;
        }
        break;
      }
      case 'Font': {
        const f = value as [unknown, number] | undefined;
        if (Array.isArray(f) && typeof f[1] === 'number') gs.fontSize = f[1];
        break;
      }
      default:
        break;
    }
  }
}

interface GlyphRun {
  str: string;
  /** Advance in unscaled text space. */
  tx: number;
}

/**
 * PDF text advance:  tx = ((w0/1000)·Tfs + Tc + Tw)·Th
 * Kerning numbers in the array shift by  -(n/1000)·Tfs·Th.
 */
function measureGlyphs(glyphs: unknown[], gs: GState): GlyphRun {
  let tx = 0;
  let str = '';
  if (!Array.isArray(glyphs)) return { str, tx };
  for (const g of glyphs) {
    if (typeof g === 'number') {
      tx -= (g / 1000) * gs.fontSize * gs.hScale;
      continue;
    }
    if (!g || typeof g !== 'object') continue;
    const glyph = g as { width?: number; unicode?: string; isSpace?: boolean };
    const w0 = (glyph.width ?? 0) / 1000;
    const ws = glyph.isSpace ? gs.wordSpacing : 0;
    tx += (w0 * gs.fontSize + gs.charSpacing + ws) * gs.hScale;
    if (typeof glyph.unicode === 'string') str += glyph.unicode;
  }
  return { str, tx };
}

/** Fraction of the em box above / below the baseline, for the run bbox. */
const ASCENT = 0.85;
const DESCENT = 0.25;

/**
 * Build a text run, carrying the **full glyph transform** so the engine can
 * redraw the label exactly where the PDF put it.
 *
 * PDF composes glyphs through
 *
 * ```
 * Trm = [Tfs·Th  0       0]        [Tm]        [CTM]
 *       [0       Tfs     0]   ×          ×
 *       [0       Ts      1]
 * ```
 *
 * and PDF glyph space is **y-up** while Canvas text space is **y-down**, so the
 * `Tfs` block is written with a negated `d` (`[Tfs·Th, 0, 0, -Tfs, 0, Ts]`).
 * That negation is the y-flip correction: the page CTM already flips y once to
 * get page-pt/y-down coordinates, and without a matching flip inside the glyph
 * box every label comes out upside-down/mirrored — only unrotated runs survive
 * by accident, because there the two flips cancel in the baseline position but
 * not in the glyph orientation.
 *
 * The bbox is the baseline segment grown by the em box, transformed — so it
 * stays correct for rotated runs (CAD rotates plenty of them).
 */
function makeTextItem(
  index: number,
  layerId: string,
  gs: GState,
  tm: Matrix,
  run: GlyphRun,
): PlanItem | null {
  // Baseline-only transform: `run.tx` is an advance in *text space*, where the
  // font size and Th are already folded in by `measureGlyphs`.
  const trm = compose(gs.ctm, compose(tm, [1, 0, 0, 1, 0, gs.textRise]));
  const s = scaleOf(trm);
  if (!Number.isFinite(s) || s === 0) return null;

  const fs = gs.fontSize;
  const matrix = compose(gs.ctm, compose(tm, [fs * gs.hScale, 0, 0, -fs, 0, gs.textRise]));
  if (!matrix.every(Number.isFinite)) return null;

  const x0 = applyX(trm, 0, 0);
  const y0 = applyY(trm, 0, 0);
  const x1 = applyX(trm, run.tx, 0);
  const y1 = applyY(trm, run.tx, 0);
  const size = Math.abs(fs) * s;

  // Em-box offsets in page pt, taken from the glyph matrix so rotation applies.
  const upX = matrix[2] * -ASCENT;
  const upY = matrix[3] * -ASCENT;
  const downX = matrix[2] * DESCENT;
  const downY = matrix[3] * DESCENT;
  const xs = [x0 + upX, x1 + upX, x0 + downX, x1 + downX];
  const ys = [y0 + upY, y1 + upY, y0 + downY, y1 + downY];
  const bx = Math.min(...xs);
  const by = Math.min(...ys);
  const bbox: Rect = { x: bx, y: by, w: Math.max(...xs) - bx, h: Math.max(...ys) - by };

  const det = matrix[0] * matrix[3] - matrix[1] * matrix[2];
  return {
    index,
    layerId,
    kind: 'text',
    path: EMPTY_PATH,
    fillRule: 'nonzero',
    fillColor: gs.fillColor,
    strokeColor: gs.textRenderMode === 1 || gs.textRenderMode === 2 ? gs.strokeColor : null,
    fillAlpha: gs.fillAlpha,
    strokeAlpha: gs.strokeAlpha,
    lineWidth: 0,
    dash: [],
    dashPhase: 0,
    lineCap: gs.lineCap,
    lineJoin: gs.lineJoin,
    bbox,
    isCircleLike: false,
    circle: null,
    text: {
      str: run.str,
      fontSize: size,
      x: x0,
      y: y0,
      width: Math.hypot(x1 - x0, y1 - y0),
      fontName: gs.fontName,
      matrix,
      angle: Math.atan2(matrix[1], matrix[0]),
      mirrored: det < 0,
    },
  };
}

function makeImageItem(
  index: number,
  layerId: string,
  gs: GState,
  img: { width?: number; height?: number; objId?: string } | undefined,
  isMask: boolean,
): PlanItem {
  // Images are painted into the unit square in user space.
  const xs = [applyX(gs.ctm, 0, 0), applyX(gs.ctm, 1, 0), applyX(gs.ctm, 0, 1), applyX(gs.ctm, 1, 1)];
  const ys = [applyY(gs.ctm, 0, 0), applyY(gs.ctm, 1, 0), applyY(gs.ctm, 0, 1), applyY(gs.ctm, 1, 1)];
  const x0 = Math.min(...xs);
  const y0 = Math.min(...ys);
  const bbox: Rect = { x: x0, y: y0, w: Math.max(...xs) - x0, h: Math.max(...ys) - y0 };
  return {
    index,
    layerId,
    kind: 'image',
    path: EMPTY_PATH,
    fillRule: 'nonzero',
    fillColor: gs.fillColor,
    strokeColor: null,
    fillAlpha: gs.fillAlpha,
    strokeAlpha: gs.strokeAlpha,
    lineWidth: 0,
    dash: [],
    dashPhase: 0,
    lineCap: gs.lineCap,
    lineJoin: gs.lineJoin,
    bbox,
    isCircleLike: false,
    circle: null,
    image: {
      width: img?.width ?? 0,
      height: img?.height ?? 0,
      objId: img?.objId ?? null,
      isMask,
    },
  };
}

const EMPTY_PATH: PathData = new Float32Array(0);

interface LayerIndex {
  layers: PlanLayer[];
  /** Build a `PlanLayer` for an OCG id that `/OCProperties` did not list. */
  makeLayer(id: string, order: number): PlanLayer;
}

/**
 * Read the optional-content groups (names + default visibility) from the PDF's
 * `/OCProperties`, preserving the document's own `/Order`.
 */
async function readLayers(pdf: PDFDocumentProxy): Promise<LayerIndex> {
  const config = await pdf.getOptionalContentConfig();
  const layers: PlanLayer[] = [];
  const seen = new Set<string>();

  const makeLayer = (id: string, order: number): PlanLayer => {
    const group = config.getGroup(id) as { name?: string | null; visible?: boolean } | null;
    return {
      id,
      name: group?.name ?? id,
      visible: group ? config.isVisible({ type: 'OCG', id }) !== false : true,
      order,
      itemCount: 0,
    };
  };

  const pushId = (id: unknown): void => {
    if (typeof id !== 'string' || seen.has(id)) return;
    seen.add(id);
    layers.push(makeLayer(id, layers.length));
  };

  // `getOrder()` returns the `/Order` array the authoring tool wrote — the same
  // order the CAD app shows in its layer palette — and falls back to plain group
  // order when the PDF has no `/Order`. Entries may be nested arrays (sub-groups)
  // or `{name, order}` label objects.
  const walk = (nodes: unknown[]): void => {
    for (const node of nodes) {
      if (Array.isArray(node)) walk(node);
      else if (node && typeof node === 'object' && 'order' in node)
        walk((node as { order: unknown[] }).order);
      else pushId(node);
    }
  };

  const order = config.getOrder();
  if (Array.isArray(order)) walk(order);

  return { layers, makeLayer };
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
