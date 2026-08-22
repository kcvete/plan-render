/**
 * Layered PDF export.
 *
 * The PNG export flattens everything. A landscape architect's next step is
 * usually Illustrator or AutoCAD, so this writer keeps the two things that have
 * to survive that trip:
 *
 *  * **the layers** — every CAD layer is recreated as a PDF optional-content
 *    group carrying its *original name*, and its content sits inside an
 *    `/OC … BDC … EMC` marked-content block, so the layer panel in Acrobat or
 *    Illustrator lists `plastnice1m`, `vegetacija`, `skica hatchi`, … exactly as
 *    the source file did;
 *  * **the linework** — strokes, filled outlines and labels are written as real
 *    PDF path and text operators (`m l c h`, `w`, `d`, `RG`, `Tj`), not pixels,
 *    so they stay selectable and editable.
 *
 * Anything a vector cannot express — the procedural ground textures, feather,
 * drop shadows, layer grain, the tree sprites — is rendered by the engine into a
 * per-layer **alpha raster** and embedded as an image XObject. Each layer ends
 * up in one of three modes:
 *
 * | mode | what gets written |
 * | --- | --- |
 * | `vector` | fills + strokes + text as PDF operators |
 * | `hybrid` | textures/sprites as one raster image, strokes still vectors |
 * | `raster` | one image — the layer has effects that bleed past its geometry |
 *
 * Layer `opacity` and `blend` are deliberately *not* baked in: the layer is
 * rendered at opacity 1 in `normal` blend and re-composited through a PDF
 * `ExtGState` (`/ca`, `/CA`, `/BM`). That is smaller, it is editable, and it is
 * what the renderer itself does. Each layer's content goes into a
 * transparency-group form XObject so a group opacity behaves the way the
 * renderer's layer buffer does rather than fading each path separately.
 *
 * Coordinates: PDF is y-up from the bottom-left, everything else in this
 * codebase is y-down from the top-left, so the page content opens with
 * `1 0 0 -1 0 H cm` and every page-pt coordinate below is written unchanged.
 */

import {
  type PDFContext,
  type PDFDict,
  PDFDocument,
  type PDFFont,
  PDFHexString,
  PDFName,
  type PDFRef,
  StandardFonts,
} from 'pdf-lib';

import { pathBounds } from '../core/path';
import { paintOrder, resolveStrokeMode, styleFor } from '../core/project';
import {
  applyPostToImageData,
  computeClosedFlags,
  isIdentityPost,
  planSymbols,
  sharedRenderer,
  soloProject,
  type PlanRenderer,
} from '../engine';
import type {
  BlendMode,
  EffectStyle,
  LayerStyle,
  PathData,
  PlanDocument,
  PlanItem,
  PostStyle,
  Project,
  Rect,
  Viewport,
} from '../types';

/**
 * pdf-lib's `context.obj()` accepts plain JS literals and turns strings into
 * `/Names`, numbers into numbers and nested objects into dictionaries. Its own
 * `LiteralObject` type is not exported, so this is the same shape by hand.
 */
type PdfLiteral = string | number | boolean | null | undefined | PDFRef | PDFDict | PdfLiteralObject;
interface PdfLiteralObject {
  [key: string]: PdfLiteral;
}

/* ------------------------------------------------------------------ */
/* Options                                                             */
/* ------------------------------------------------------------------ */

export interface PdfExportOptions {
  /** Resolution of the embedded rasters. Vector linework is resolution-free. */
  dpi?: number;
  /**
   * Cap on the pixels of one layer raster. A 200-dpi full page is 62 Mpx per
   * layer and eleven of those is an export nobody wants to open; layers past
   * the cap are rendered at a proportionally lower dpi. Default 24 Mpx.
   */
  maxRasterPixels?: number;
  /** JPEG quality for the opaque background sheet. Default 0.86. */
  jpegQuality?: number;
  /** 0..1, reported as layers are written. */
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  /** Reuse an existing renderer instead of the per-document shared one. */
  renderer?: PlanRenderer;
  /** Title recorded in the document info dictionary. */
  title?: string;
}

export type LayerMode = 'vector' | 'hybrid' | 'raster';

/** What a finished export contains — surfaced for the status line and tests. */
export interface PdfExportReport {
  blob: Blob;
  pageSize: { width: number; height: number };
  /** Layer names, back to front — the list `/OCProperties /D /Order` holds. */
  layerNames: string[];
  layers: {
    id: string;
    name: string;
    mode: LayerMode;
    on: boolean;
    /** Number of distinct paint runs written as vectors. */
    vectorRuns: number;
    rasterPixels: number;
  }[];
  bytes: number;
}

const DEFAULT_MAX_RASTER_PIXELS = 24_000_000;

/* ------------------------------------------------------------------ */
/* Public entry point                                                  */
/* ------------------------------------------------------------------ */

/**
 * Write `project` applied to `doc` as a layered PDF.
 *
 * ```ts
 * const blob = await exportLayeredPdf(doc, project, { dpi: 150 });
 * ```
 */
export async function exportLayeredPdf(
  doc: PlanDocument,
  project: Project,
  options: PdfExportOptions = {},
): Promise<Blob> {
  return (await exportLayeredPdfReport(doc, project, options)).blob;
}

/** {@link exportLayeredPdf}, plus a description of what was written. */
export async function exportLayeredPdfReport(
  doc: PlanDocument,
  project: Project,
  options: PdfExportOptions = {},
): Promise<PdfExportReport> {
  const dpi = Math.max(24, options.dpi ?? 150);
  const maxRasterPixels = Math.max(1e5, options.maxRasterPixels ?? DEFAULT_MAX_RASTER_PIXELS);
  const renderer = options.renderer ?? sharedRenderer(doc);
  const page = doc.pageSize;
  const W = page.width;
  const H = page.height;

  const pdf = await PDFDocument.create();
  pdf.setTitle(options.title ?? project.name ?? 'Plan Render');
  pdf.setProducer('Plan Render');
  pdf.setCreator('Plan Render');
  const ctx = pdf.context;
  const pdfPage = pdf.addPage([W, H]);
  const helvetica = await pdf.embedFont(StandardFonts.Helvetica);

  const grade = createGrader(project.post);
  const itemsByLayer = bucketByLayer(doc);
  const closedFlags = computeClosedFlags(doc.items);

  const gs = new ExtGStates(ctx);
  const pageXObjects = new Map<string, PDFRef>();
  const properties = new Map<string, PDFRef>();
  const ocgs: { ref: PDFRef; on: boolean }[] = [];

  const body: string[] = [];
  body.push('q', `1 0 0 -1 0 ${num(H)} cm`);

  /* ---- background --------------------------------------------------- */
  // The page background is always opaque and always covers the whole sheet, so
  // a flat rect covers the plain case and one JPEG covers everything else
  // (paper texture, page-wide grain, vignette).
  const bg = project.background;
  if (bg.mode === 'color' && bg.grain === 0 && bg.vignette === 0) {
    body.push(`${rgOps(grade(bg.color))} rg`, `0 0 ${num(W)} ${num(H)} re f`);
  } else {
    const scale = fitScale(dpi / 72, W, H, maxRasterPixels);
    const result = await renderer.render(hideAllLayers(project), {
      dpi: scale * 72,
      signal: options.signal,
    });
    const ref = addOpaqueImage(pdf, result.canvas, options.jpegQuality ?? 0.86);
    if (ref) {
      pageXObjects.set('BgIm', ref);
      body.push('q', `${num(W)} 0 0 ${num(-H)} 0 ${num(H)} cm`, '/BgIm Do', 'Q');
    }
  }
  throwIfAborted(options.signal);

  /* ---- layers ------------------------------------------------------- */
  const order = paintOrder(doc, project);
  const report: PdfExportReport['layers'] = [];
  const layerNames: string[] = [];
  let done = 0;

  for (const layerId of order) {
    throwIfAborted(options.signal);
    options.onProgress?.(++done / (order.length + 1));

    const layer = doc.layerById.get(layerId);
    if (!layer) continue;
    const style = styleFor(project, layerId);
    const items = itemsByLayer.get(layerId) ?? [];
    const symbols = planSymbols(items, style.symbols);
    if (items.length === 0 && symbols.placements.length === 0) continue;

    // A hidden layer still becomes an OCG — one that is simply OFF. That is
    // what "layered" means to a CAD user: the geometry is in the file and a
    // checkbox brings it back.
    const on = style.visible && style.opacity > 0;
    const mode = classifyLayer(style, items);

    const content: string[] = [];
    const localXObjects = new Map<string, PDFRef>();
    const localGs = new ExtGStates(ctx);
    let rasterPixels = 0;

    /* raster part */
    if (on && mode !== 'vector') {
      const view = rasterViewport(items, symbols.maxRadius, renderer, project, layerId, page);
      if (view) {
        const scale = fitScale(dpi / 72, view.width, view.height, maxRasterPixels);
        const result = await renderer.renderLayerToCanvas(
          project,
          layerId,
          { dpi: scale * 72, viewport: view, signal: options.signal },
          // In hybrid mode the strokes are written as vectors below, so the
          // raster must not draw them as well.
          { strokes: mode === 'hybrid' ? false : undefined },
        );
        rasterPixels = result.width * result.height;
        const ref = addAlphaImage(pdf, result.canvas);
        if (ref) {
          localXObjects.set('Im0', ref);
          content.push(
            'q',
            `${num(view.width)} 0 0 ${num(-view.height)} ${num(view.x)} ${num(view.y + view.height)} cm`,
            '/Im0 Do',
            'Q',
          );
        }
      }
    }

    /* vector part */
    let vectorRuns = 0;
    if (on && mode !== 'raster') {
      const emitted = emitVectors(items, style, {
        closedFlags,
        skip: symbols.skip,
        fills: mode === 'vector',
        text: mode === 'vector',
        gs: localGs,
        font: helvetica,
        grade,
      });
      vectorRuns = emitted.runs;
      content.push(...emitted.lines);
    }

    const index = ocgs.length;
    const ocgRef = ctx.register(
      ctx.obj({ Type: 'OCG', Name: PDFHexString.fromText(layer.name) }),
    );
    ocgs.push({ ref: ocgRef, on });
    layerNames.push(layer.name);
    properties.set(`oc${index}`, ocgRef);

    if (content.length > 0) {
      const formRef = ctx.register(
        ctx.flateStream(content.join('\n'), {
          Type: 'XObject',
          Subtype: 'Form',
          FormType: 1,
          BBox: ctx.obj([0, 0, W, H]),
          // The transparency group is what makes the group's `/ca` behave like
          // the renderer's layer buffer instead of fading each path on its own.
          Group: ctx.obj({ Type: 'Group', S: 'Transparency', CS: 'DeviceRGB' }),
          Resources: ctx.obj({
            XObject: dictOf(ctx, localXObjects),
            ExtGState: localGs.dict(),
            Font: ctx.obj({ F1: helvetica.ref }),
            ProcSet: ctx.obj(['PDF', 'Text', 'ImageC', 'ImageB']),
          }),
        }),
      );
      pageXObjects.set(`Fm${index}`, formRef);
      const stateName = gs.get({
        ca: clamp01(style.opacity),
        CA: clamp01(style.opacity),
        BM: pdfBlend(layerBlend(style)),
      });
      body.push(`/OC /oc${index} BDC`, 'q', `/${stateName} gs`, `/Fm${index} Do`, 'Q', 'EMC');
    }

    report.push({ id: layerId, name: layer.name, mode, on, vectorRuns, rasterPixels });
  }

  body.push('Q');

  /* ---- assemble ----------------------------------------------------- */
  pdfPage.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(body.join('\n'))));
  pdfPage.node.set(
    PDFName.of('Resources'),
    ctx.obj({
      XObject: dictOf(ctx, pageXObjects),
      ExtGState: gs.dict(),
      Properties: dictOf(ctx, properties),
      Font: ctx.obj({ F1: helvetica.ref }),
      ProcSet: ctx.obj(['PDF', 'Text', 'ImageC', 'ImageB']),
    }),
  );

  const allRefs = ocgs.map((o) => o.ref);
  pdf.catalog.set(
    PDFName.of('OCProperties'),
    ctx.obj({
      OCGs: ctx.obj(allRefs),
      D: ctx.obj({
        Name: PDFHexString.fromText('Layers'),
        // `/Order` is what a viewer's layer panel renders, back to front.
        Order: ctx.obj(allRefs),
        ON: ctx.obj(ocgs.filter((o) => o.on).map((o) => o.ref)),
        OFF: ctx.obj(ocgs.filter((o) => !o.on).map((o) => o.ref)),
        BaseState: 'ON',
        ListMode: 'AllPages',
      }),
    }),
  );

  options.onProgress?.(1);
  // Object streams would hide the OCG dictionaries from a naive `grep`, and the
  // saving is negligible next to the embedded imagery.
  const bytes = await pdf.save({ useObjectStreams: false });
  const blob = new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' });
  return {
    blob,
    pageSize: { width: W, height: H },
    layerNames,
    layers: report,
    bytes: bytes.length,
  };
}

/* ------------------------------------------------------------------ */
/* Layer classification                                                */
/* ------------------------------------------------------------------ */

/**
 * Per-layer effects are defined over the layer's *composited alpha* — feather
 * blurs the silhouette, the shadows are offset copies of it — and no PDF
 * operator reproduces that, so those layers go out as one image. Textures and
 * tree sprites only need the painted areas rasterised, which leaves their
 * strokes free to stay vectors.
 */
export function classifyLayer(style: LayerStyle, items: readonly PlanItem[]): LayerMode {
  if (layerHasEffects(style.effects)) return 'raster';
  if (style.fill.mode === 'texture') return 'hybrid';
  if (style.symbols.mode === 'trees') return 'hybrid';
  for (const item of items) if (item.kind === 'image') return 'hybrid';
  return 'vector';
}

/** Mirrors `engine/effects.ts#hasEffects` for the non-preview case. */
function layerHasEffects(effects: EffectStyle): boolean {
  if (effects.dropShadow.enabled && effects.dropShadow.opacity > 0) return true;
  if (effects.innerShadow.enabled && effects.innerShadow.opacity > 0) return true;
  if (effects.feather > 0) return true;
  if (effects.grain > 0) return true;
  return false;
}

/** The same rule the renderer uses to pick a layer's composite mode. */
function layerBlend(style: LayerStyle): BlendMode {
  return style.fill.blend !== 'normal' ? style.fill.blend : style.stroke.blend;
}

/* ------------------------------------------------------------------ */
/* Vector emission                                                     */
/* ------------------------------------------------------------------ */

interface EmitOptions {
  closedFlags: Uint8Array;
  skip: ReadonlySet<number>;
  /** Emit fills (false when a raster already carries them). */
  fills: boolean;
  text: boolean;
  gs: ExtGStates;
  font: PDFFont;
  grade: (hex: string) => Rgb;
}

/**
 * Resolve each item's paint exactly the way `engine/layerPaint.ts` does, then
 * write it as PDF operators.
 *
 * Consecutive items that land on the same paint are merged into one path plus
 * one `f` / `S` — the same run batching the canvas renderer does, and what keeps
 * a 1,500-item layer down to a few hundred operators without ever reordering
 * the paint.
 */
export function emitVectors(
  items: readonly PlanItem[],
  style: LayerStyle,
  opts: EmitOptions,
): { lines: string[]; runs: number } {
  const lines: string[] = [];
  const sourceStrokeColor = resolveStrokeMode(style.stroke) === 'source';
  const styledFill = style.fill.mode === 'color';
  const strokeOn = style.stroke.enabled;
  // `useSourceWidth` with an explicit non-zero width still means "use my
  // width" — same allowance the renderer makes for presets in the wild.
  const overrideWidth = !style.stroke.useSourceWidth || style.stroke.width > 0;
  const styleDash = style.stroke.dash.length > 0 ? style.stroke.dash : null;

  let openKey: string | null = null;
  let openKind: 'fill' | 'stroke' | null = null;
  let openRule: 'nonzero' | 'evenodd' = 'nonzero';
  const buffer: string[] = [];
  let runs = 0;

  const flush = (): void => {
    if (openKind && buffer.length > 0) {
      lines.push(...buffer);
      lines.push(openKind === 'fill' ? (openRule === 'evenodd' ? 'f*' : 'f') : 'S');
      lines.push('Q');
    }
    buffer.length = 0;
    openKey = null;
    openKind = null;
  };

  const texts: PlanItem[] = [];

  for (const item of items) {
    if (opts.skip.has(item.index)) continue;
    if (item.kind === 'image') continue;
    if (item.kind === 'text') {
      if (opts.text) texts.push(item);
      continue;
    }
    if (item.path.length === 0) continue;
    const closed = opts.closedFlags[item.index] === 1;

    /* ---- fill ---- */
    if (opts.fills) {
      let fillColor: string | null = null;
      let fillAlpha = 0;
      if (styledFill) {
        if (wantsStyledFill(item, closed)) {
          fillColor = style.fill.color;
          fillAlpha = style.fill.opacity;
        }
      } else if (style.fill.mode === 'none' && item.fillColor && item.kind !== 'stroke') {
        fillColor = item.fillColor;
        fillAlpha = item.fillAlpha;
      }
      if (fillColor && fillAlpha > 0) {
        const key = `f|${fillColor}|${fillAlpha}|${item.fillRule}`;
        if (openKey !== key) {
          flush();
          openKey = key;
          openKind = 'fill';
          openRule = item.fillRule;
          buffer.push(
            'q',
            `/${opts.gs.get({ ca: fillAlpha })} gs`,
            `${rgOps(opts.grade(fillColor))} rg`,
          );
          runs++;
        }
        buffer.push(pathOps(item.path));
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
    // colour override also outlines source-filled shapes.
    if (sourceStrokeColor && !sourceStroked) continue;
    const strokeAlpha = (sourceStroked ? item.strokeAlpha : 1) * style.stroke.opacity;
    if (strokeAlpha <= 0) continue;

    // `0 w` is PDF's own hairline — the device-thinnest line, which is exactly
    // what `lineWidth === 0` means coming out of core.
    const width = Math.max(0, overrideWidth ? style.stroke.width : item.lineWidth);
    const dash = styleDash ?? (item.dash.length ? item.dash : null);
    const dashPhase = styleDash ? 0 : item.dashPhase;
    const key =
      `s|${strokeColor}|${strokeAlpha}|${width}|` +
      `${dash ? dash.join(',') : ''}:${dashPhase}|${item.lineCap}|${item.lineJoin}`;
    if (openKey !== key) {
      flush();
      openKey = key;
      openKind = 'stroke';
      buffer.push(
        'q',
        `/${opts.gs.get({ CA: strokeAlpha })} gs`,
        `${rgOps(opts.grade(strokeColor))} RG`,
        `${num(width)} w`,
        `${capCode(item.lineCap)} J`,
        `${joinCode(item.lineJoin)} j`,
        dash && dash.length > 0 ? `[${dash.map((d) => num(d)).join(' ')}] ${num(dashPhase)} d` : '[] 0 d',
      );
      runs++;
    }
    buffer.push(pathOps(item.path));
  }
  flush();

  if (texts.length > 0) runs += emitText(lines, texts, style, opts);
  return { lines, runs };
}

/** `engine/layerPaint.ts#wantsStyledFill`. */
function wantsStyledFill(item: PlanItem, closed: boolean): boolean {
  if (item.kind === 'fill' || item.kind === 'fillstroke') return true;
  if (item.kind === 'stroke') return closed;
  return false;
}

/**
 * Labels, as real PDF text in Helvetica.
 *
 * Core deliberately keeps no font programs (CONTRACTS §3), so the string is
 * re-set in a standard face and horizontally squeezed to the advance width the
 * original glyph run occupied — the same trick the canvas renderer plays, so
 * the label lands where CAD put it whatever face is substituted.
 */
function emitText(
  lines: string[],
  items: readonly PlanItem[],
  style: LayerStyle,
  opts: EmitOptions,
): number {
  let runs = 0;
  const sourceColor = style.fill.mode === 'none';
  for (const item of items) {
    const info = item.text;
    if (!info || !info.str) continue;
    const color = sourceColor ? (item.fillColor ?? item.strokeColor) : style.fill.color;
    if (!color) continue;
    const alpha = sourceColor ? item.fillAlpha : style.fill.opacity;
    if (alpha <= 0) continue;
    const str = toWinAnsi(info.str);
    if (!str) continue;
    const size = Math.max(info.fontSize, 0.01);
    let kx = 1;
    try {
      const measured = opts.font.widthOfTextAtSize(str, size);
      if (info.width > 0 && measured > 0 && Math.abs(measured - info.width) / info.width > 0.08) {
        kx = info.width / measured;
      }
    } catch {
      /* an unmeasurable string still gets written, at its natural width */
    }
    lines.push(
      'q',
      `/${opts.gs.get({ ca: alpha })} gs`,
      `${rgOps(opts.grade(color))} rg`,
      'BT',
      `/F1 ${num(size)} Tf`,
      // The page CTM is y-flipped; this text matrix flips the glyphs upright.
      `${num(kx)} 0 0 -1 ${num(info.x)} ${num(info.y)} Tm`,
      `(${escapeString(str)}) Tj`,
      'ET',
      'Q',
    );
    runs++;
  }
  return runs;
}

/* ------------------------------------------------------------------ */
/* Path + operator formatting                                          */
/* ------------------------------------------------------------------ */

/** Flat {@link PathData} → `m l c h` operators. Quadratics become cubics. */
export function pathOps(data: PathData): string {
  const out: string[] = [];
  let i = 0;
  let cx = 0;
  let cy = 0;
  while (i < data.length) {
    const cmd = data[i++];
    if (cmd === 0) {
      cx = data[i++];
      cy = data[i++];
      out.push(`${num(cx)} ${num(cy)} m`);
    } else if (cmd === 1) {
      cx = data[i++];
      cy = data[i++];
      out.push(`${num(cx)} ${num(cy)} l`);
    } else if (cmd === 2) {
      const x1 = data[i++];
      const y1 = data[i++];
      const x2 = data[i++];
      const y2 = data[i++];
      cx = data[i++];
      cy = data[i++];
      out.push(`${num(x1)} ${num(y1)} ${num(x2)} ${num(y2)} ${num(cx)} ${num(cy)} c`);
    } else if (cmd === 3) {
      // PDF has no quadratic operator: raise the single control point.
      const qx = data[i++];
      const qy = data[i++];
      const x = data[i++];
      const y = data[i++];
      const c1x = cx + (2 / 3) * (qx - cx);
      const c1y = cy + (2 / 3) * (qy - cy);
      const c2x = x + (2 / 3) * (qx - x);
      const c2y = y + (2 / 3) * (qy - y);
      cx = x;
      cy = y;
      out.push(`${num(c1x)} ${num(c1y)} ${num(c2x)} ${num(c2y)} ${num(x)} ${num(y)} c`);
    } else if (cmd === 4) {
      out.push('h');
    } else {
      break; // corrupt buffer — stop rather than emit garbage
    }
  }
  return out.join('\n');
}

/** Compact fixed-point number: PDF has no exponent notation. */
export function num(v: number): string {
  if (!Number.isFinite(v)) return '0';
  const r = Math.round(v * 1000) / 1000;
  if (Number.isInteger(r)) return String(r);
  return r.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

function capCode(cap: CanvasLineCap): number {
  return cap === 'round' ? 1 : cap === 'square' ? 2 : 0;
}

function joinCode(join: CanvasLineJoin): number {
  return join === 'round' ? 1 : join === 'bevel' ? 2 : 0;
}

function escapeString(s: string): string {
  return s.replace(/[\\()]/g, (m) => `\\${m}`).replace(/[\r\n\t]/g, ' ');
}

/**
 * The standard-14 faces only carry WinAnsi, and Slovenian CAD labels are full
 * of č/š/ž. Fold the accents away rather than dropping the label or letting the
 * font embedder throw halfway through an export.
 */
export function toWinAnsi(s: string): string {
  const folded = s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
  let out = '';
  for (const ch of folded) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 32 && code <= 126) out += ch;
  }
  return out.trim();
}

/* ------------------------------------------------------------------ */
/* Colour + post grade                                                 */
/* ------------------------------------------------------------------ */

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function rgOps(c: Rgb): string {
  return `${num(c.r / 255)} ${num(c.g / 255)} ${num(c.b / 255)}`;
}

function parseHex(hex: string): Rgb {
  const v = hex.trim().replace(/^#/, '');
  const full = v.length === 3 ? v[0] + v[0] + v[1] + v[1] + v[2] + v[2] : v;
  const n = Number.parseInt(full.slice(0, 6), 16);
  if (!Number.isFinite(n)) return { r: 0, g: 0, b: 0 };
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/**
 * The project's post grade is a per-pixel curve over the finished composite.
 * The rasters get it for free — the renderer applies it — but a vector's colour
 * has to be graded here or the linework drifts away from the imagery it sits
 * on. Running the engine's own `applyPostToImageData` over a 1×1 buffer is what
 * guarantees the two agree exactly.
 */
function createGrader(post: PostStyle): (hex: string) => Rgb {
  const cache = new Map<string, Rgb>();
  const identity = isIdentityPost(post);
  return (hex: string): Rgb => {
    const cached = cache.get(hex);
    if (cached) return cached;
    let c = parseHex(hex);
    if (!identity) {
      try {
        const px = new ImageData(new Uint8ClampedArray([c.r, c.g, c.b, 255]), 1, 1);
        applyPostToImageData(px, post);
        c = { r: px.data[0], g: px.data[1], b: px.data[2] };
      } catch {
        /* no `ImageData` in this host: ship the ungraded colour */
      }
    }
    cache.set(hex, c);
    return c;
  };
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/* ------------------------------------------------------------------ */
/* ExtGState pool                                                      */
/* ------------------------------------------------------------------ */

interface GsSpec {
  ca?: number;
  CA?: number;
  BM?: string;
}

/** Deduplicated `/ExtGState` entries — one per distinct alpha/blend triple. */
class ExtGStates {
  private readonly ctx: PDFContext;
  private readonly byKey = new Map<string, string>();
  private readonly entries = new Map<string, PDFRef>();

  constructor(ctx: PDFContext) {
    this.ctx = ctx;
  }

  get(spec: GsSpec): string {
    const ca = spec.ca === undefined ? undefined : clamp01(spec.ca);
    const CA = spec.CA === undefined ? undefined : clamp01(spec.CA);
    const BM = spec.BM ?? 'Normal';
    const key = `${ca ?? '-'}|${CA ?? '-'}|${BM}`;
    const found = this.byKey.get(key);
    if (found) return found;
    const name = `G${this.byKey.size}`;
    const literal: PdfLiteralObject = { Type: 'ExtGState', BM };
    if (ca !== undefined) literal.ca = ca;
    if (CA !== undefined) literal.CA = CA;
    this.byKey.set(key, name);
    this.entries.set(name, this.ctx.register(this.ctx.obj(literal)));
    return name;
  }

  dict(): PDFDict {
    return dictOf(this.ctx, this.entries);
  }
}

function dictOf(ctx: PDFContext, entries: Map<string, PDFRef>): PDFDict {
  const literal: PdfLiteralObject = {};
  for (const [name, ref] of entries) literal[name] = ref;
  return ctx.obj(literal);
}

/** {@link BlendMode} → the PDF `/BM` name. */
export function pdfBlend(mode: BlendMode): string {
  switch (mode) {
    case 'multiply':
      return 'Multiply';
    case 'screen':
      return 'Screen';
    case 'overlay':
      return 'Overlay';
    case 'darken':
      return 'Darken';
    case 'lighten':
      return 'Lighten';
    case 'color-burn':
      return 'ColorBurn';
    case 'color-dodge':
      return 'ColorDodge';
    case 'soft-light':
      return 'SoftLight';
    case 'hard-light':
      return 'HardLight';
    case 'hue':
      return 'Hue';
    case 'saturation':
      return 'Saturation';
    case 'color':
      return 'Color';
    case 'luminosity':
      return 'Luminosity';
    default:
      return 'Normal';
  }
}

/* ------------------------------------------------------------------ */
/* Images                                                              */
/* ------------------------------------------------------------------ */

type AnyCanvasLike = HTMLCanvasElement | OffscreenCanvas;

function readPixels(canvas: AnyCanvasLike): ImageData | null {
  const ctx = (canvas as HTMLCanvasElement).getContext('2d', {
    willReadFrequently: true,
  }) as CanvasRenderingContext2D | null;
  if (!ctx || canvas.width === 0 || canvas.height === 0) return null;
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

/**
 * A layer raster: de-interleaved into a `DeviceRGB` image plus a `DeviceGray`
 * `/SMask`, both Flate-compressed — the lossless, PNG-equivalent path. JPEG is
 * wrong here: its 8×8 blocks would bleed the black of the transparent margin
 * into the layer's own edge, which is visible everywhere a layer has a soft
 * boundary. Fully opaque rasters skip the soft mask; empty ones are dropped.
 */
export function addAlphaImage(pdf: PDFDocument, canvas: AnyCanvasLike): PDFRef | null {
  const image = readPixels(canvas);
  if (!image) return null;
  const { width, height, data } = image;
  const n = width * height;
  const rgb = new Uint8Array(n * 3);
  const alpha = new Uint8Array(n);
  let opaque = true;
  let anyVisible = false;
  for (let i = 0, p = 0, q = 0; q < n; i += 4, p += 3, q++) {
    rgb[p] = data[i];
    rgb[p + 1] = data[i + 1];
    rgb[p + 2] = data[i + 2];
    const a = data[i + 3];
    alpha[q] = a;
    if (a !== 255) opaque = false;
    if (a !== 0) anyVisible = true;
  }
  if (!anyVisible) return null;

  const ctx = pdf.context;
  const literal: PdfLiteralObject = {
    Type: 'XObject',
    Subtype: 'Image',
    Width: width,
    Height: height,
    ColorSpace: 'DeviceRGB',
    BitsPerComponent: 8,
  };
  if (!opaque) {
    literal.SMask = ctx.register(
      ctx.flateStream(alpha, {
        Type: 'XObject',
        Subtype: 'Image',
        Width: width,
        Height: height,
        ColorSpace: 'DeviceGray',
        BitsPerComponent: 8,
      }),
    );
  }
  return ctx.register(ctx.flateStream(rgb, literal));
}

/**
 * The background sheet is opaque, full-bleed and usually a photographic-looking
 * texture, so its JPEG bytes go in verbatim under `/DCTDecode` — an order of
 * magnitude smaller than Flate for that kind of image, and with no alpha edge
 * to smear.
 */
function addOpaqueImage(
  pdf: PDFDocument,
  canvas: AnyCanvasLike,
  quality: number,
): PDFRef | null {
  const bytes = encodeJpegSync(canvas, quality);
  if (!bytes) return addAlphaImage(pdf, canvas);
  return pdf.context.register(
    pdf.context.stream(bytes, {
      Type: 'XObject',
      Subtype: 'Image',
      Width: canvas.width,
      Height: canvas.height,
      ColorSpace: 'DeviceRGB',
      BitsPerComponent: 8,
      Filter: 'DCTDecode',
    }),
  );
}

/**
 * JPEG bytes without a round trip through `Blob`. `toDataURL` is the only
 * synchronous encoder a canvas offers and `OffscreenCanvas` does not have it,
 * so an offscreen source falls back to the Flate path.
 */
function encodeJpegSync(canvas: AnyCanvasLike, quality: number): Uint8Array | null {
  const el = canvas as HTMLCanvasElement;
  if (typeof el.toDataURL !== 'function') return null;
  try {
    const url = el.toDataURL('image/jpeg', quality);
    if (!url.startsWith('data:image/jpeg')) return null;
    const binary = atob(url.slice(url.indexOf(',') + 1));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Geometry helpers                                                    */
/* ------------------------------------------------------------------ */

function bucketByLayer(doc: PlanDocument): Map<string, PlanItem[]> {
  const map = new Map<string, PlanItem[]>();
  for (const layer of doc.layers) map.set(layer.id, []);
  for (const item of doc.items) {
    let bucket = map.get(item.layerId);
    if (!bucket) {
      bucket = [];
      map.set(item.layerId, bucket);
    }
    bucket.push(item);
  }
  return map;
}

function hideAllLayers(project: Project): Project {
  const styles: Record<string, LayerStyle> = {};
  for (const [id, style] of Object.entries(project.styles)) {
    styles[id] = { ...style, visible: false };
  }
  return { ...project, styles, order: [] };
}

/**
 * The page-pt rectangle a layer's raster has to cover: the union of its item
 * bounds, grown by whatever its effects and sprites reach past that, clamped to
 * the page and snapped outwards to whole points. Cropping matters — most layers
 * occupy a fraction of the sheet, and a full-page raster each would multiply the
 * file size by an order of magnitude.
 */
function rasterViewport(
  items: readonly PlanItem[],
  maxSymbolRadius: number,
  renderer: PlanRenderer,
  project: Project,
  layerId: string,
  page: { width: number; height: number },
): Viewport | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const item of items) {
    const b: Rect =
      item.bbox.w > 0 || item.bbox.h > 0
        ? item.bbox
        : item.path.length > 0
          ? pathBounds(item.path)
          : item.bbox;
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
    if (b.x < x0) x0 = b.x;
    if (b.y < y0) y0 = b.y;
    if (b.x + b.w > x1) x1 = b.x + b.w;
    if (b.y + b.h > y1) y1 = b.y + b.h;
  }
  if (!Number.isFinite(x0) || !Number.isFinite(x1)) return null;

  const pad = renderer.paddingPt(soloProject(project, layerId), false) + maxSymbolRadius + 2;
  const rx = Math.max(0, Math.floor(x0 - pad));
  const ry = Math.max(0, Math.floor(y0 - pad));
  const rw = Math.min(page.width, Math.ceil(x1 + pad)) - rx;
  const rh = Math.min(page.height, Math.ceil(y1 + pad)) - ry;
  if (rw <= 0 || rh <= 0) return null;
  return { x: rx, y: ry, width: rw, height: rh };
}

/** Largest scale (output px per page pt) that keeps `w × h` under the cap. */
function fitScale(scale: number, w: number, h: number, maxPixels: number): number {
  const px = w * scale * h * scale;
  if (px <= maxPixels) return scale;
  return scale * Math.sqrt(maxPixels / px);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}
