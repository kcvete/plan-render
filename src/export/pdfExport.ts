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
 * A layer is expanded into the same passes the renderer paints — the base style
 * plus one per colour sub-rule (`LayerStyle.rules`) — and each pass is written
 * on its own. That is what lets one layer keep its linework and labels as live
 * vectors while a single rule inside it (the pond's water texture and inner
 * shadow, say) goes out as a small raster.
 *
 * Anything a vector cannot express — the procedural ground textures, feather,
 * drop shadows, layer grain, the tree sprites — is rendered by the engine into a
 * per-pass **alpha raster** and embedded as an image XObject. Each pass ends
 * up in one of three modes:
 *
 * | mode | what gets written |
 * | --- | --- |
 * | `vector` | fills + strokes + text as PDF operators |
 * | `hybrid` | textures/sprites as one raster image, strokes still vectors |
 * | `raster` | one image — the layer has effects that bleed past its geometry |
 *
 * `opacity` and `blend` are deliberately *not* baked in: a pass is rendered at
 * opacity 1 in `normal` blend and re-composited through a PDF `ExtGState`
 * (`/ca`, `/CA`, `/BM`). That is smaller, it is editable, and it is what the
 * renderer itself does. Each pass's content goes into a transparency-group form
 * XObject so a group opacity behaves the way the renderer's pass buffer does
 * rather than fading each path separately; all of a layer's forms sit inside
 * that layer's one `/OC … BDC` block.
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
import {
  activeClip,
  clipTargetsPass,
  firstMatchingRule,
  layerRules,
  paintOrder,
  resolveFillOverride,
  resolveStrokeMode,
  ruleLayerStyle,
  styleFor,
} from '../core/project';
import {
  applyPostToImageData,
  computeClosedFlags,
  computeLooseClosedFlags,
  isIdentityPost,
  planSymbols,
  sharedRenderer,
  soloProject,
  type PlanRenderer,
} from '../engine';
import {
  buildAnnotations,
  loadSwatchAssets,
  renderSwatchCanvas,
  swatchFallbackColor,
  swatchIsFlat,
  type AnnotShape,
  type AnnotSwatch,
  type SwatchAssets,
} from '../engine/annotations';
import { buildClipSource } from '../engine/clip';
import type {
  BlendMode,
  EffectStyle,
  FillOverride,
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

/** Name of the optional-content group the annotations are written into. */
export const ANNOTATION_LAYER_NAME = 'Annotations';
/** Its synthetic id in {@link PdfExportReport.layers} — no OCG in the source has it. */
export const ANNOTATION_LAYER_ID = '__annotations__';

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
  // `TextStyle.fontFamily` picks one of these; all three are standard-14, so
  // they cost a dictionary each and no font program.
  const fonts: FontSet = {
    sans: await pdf.embedFont(StandardFonts.Helvetica),
    serif: await pdf.embedFont(StandardFonts.TimesRoman),
    mono: await pdf.embedFont(StandardFonts.Courier),
  };
  const fontDict = (): PDFDict =>
    ctx.obj({ F1: fonts.sans.ref, F2: fonts.serif.ref, F3: fonts.mono.ref });

  const grade = createGrader(project.post);
  const itemsByLayer = bucketByLayer(doc);
  const closedFlags = computeClosedFlags(doc.items);
  // The 2 pt-gap pass `fillOverride: 'closed'` wants. A second walk over 48k
  // path buffers, so it is built only if some style actually asks for it.
  let looseFlags: Uint8Array | null = null;
  const flagsFor = (override: FillOverride): Uint8Array => {
    if (override !== 'closed') return closedFlags;
    looseFlags ??= computeLooseClosedFlags(doc.items);
    return looseFlags;
  };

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
  const plainPaper = bg.mode === 'color' && bg.grain === 0 && bg.vignette === 0;
  // …but the flat rect is only equivalent to the render when the render would
  // have put nothing *else* on the sheet, and the site shadow is exactly that:
  // a page-level element cast by the clip mask, painted between the paper and
  // the first layer. It cannot come back later either — every per-layer raster
  // below is rendered with `transparent: true`, which suppresses it. So a plain
  // paper plus a clip that casts a shadow has to take the raster branch.
  // Reachable with what ships: the `flat` preset is colour / grain 0 /
  // vignette 0, and `defaultClip()` turns its shadow on.
  const clipShadowSource = buildClipSource(doc, project);
  const castsSiteShadow =
    clipShadowSource !== null &&
    clipShadowSource.shadow !== null &&
    clipShadowSource.mode !== 'outside';
  if (plainPaper && !castsSiteShadow) {
    body.push(`${rgOps(grade(bg.color))} rg`, `0 0 ${num(W)} ${num(H)} re f`);
  } else {
    const scale = fitScale(dpi / 72, W, H, maxRasterPixels);
    const result = await renderer.render(hideAllLayers(project), {
      dpi: scale * 72,
      signal: options.signal,
      // The annotations get their own OCG below; baking them into the opaque
      // background sheet would print them twice and make them un-hideable.
      skipAnnotations: true,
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
  // A clipped pass has to go out as a raster: the mask is applied to the pass's
  // *composite* by the engine, and `renderLayerToCanvas` below picks it up for
  // free because it renders through the same project. Vector passes cannot
  // carry it, so `classifyLayer` is told which ones are clipped.
  const clip = activeClip(project);
  const report: PdfExportReport['layers'] = [];
  const layerNames: string[] = [];
  let done = 0;
  let formSeq = 0;

  for (const layerId of order) {
    throwIfAborted(options.signal);
    options.onProgress?.(++done / (order.length + 1));

    const layer = doc.layerById.get(layerId);
    if (!layer) continue;
    const style = styleFor(project, layerId);
    const items = itemsByLayer.get(layerId) ?? [];
    if (items.length === 0) continue;

    // A hidden layer still becomes an OCG — one that is simply OFF. That is
    // what "layered" means to a CAD user: the geometry is in the file and a
    // checkbox brings it back.
    const on = style.visible && style.opacity > 0;
    // One pass per colour sub-rule, in the renderer's own order, so the file
    // matches the screen: the pond keeps its water texture, the streams their
    // slate wash, the field hatch its own stroke colour.
    const passes = layerPasses(style, items);
    const modes: LayerMode[] = [];
    const drawn: { name: string; opacity: number; blend: BlendMode }[] = [];
    let vectorRuns = 0;
    let rasterPixels = 0;

    for (const pass of passes) {
      throwIfAborted(options.signal);
      const symbols = planSymbols(pass.items, pass.style.symbols);
      const clipped =
        clip !== null &&
        clipTargetsPass(clip, {
          layerId,
          layerName: layer.name,
          ruleId: pass.ruleId,
          style: pass.style,
          items: pass.items,
        });
      const mode = classifyLayer(pass.style, pass.items, clipped);
      modes.push(mode);
      if (!on) continue;

      const content: string[] = [];
      const localXObjects = new Map<string, PDFRef>();
      const localGs = new ExtGStates(ctx);

      /* raster part */
      if (mode !== 'vector') {
        const solo = soloProject(project, layerId, { onlyPass: pass.ruleId });
        const view = rasterViewport(pass.items, symbols.maxRadius, renderer, solo, layerId, page);
        if (view) {
          const scale = fitScale(dpi / 72, view.width, view.height, maxRasterPixels);
          const result = await renderer.renderLayerToCanvas(
            project,
            layerId,
            { dpi: scale * 72, viewport: view, signal: options.signal },
            {
              // In hybrid mode the strokes are written as vectors below, so the
              // raster must not draw them as well.
              strokes: mode === 'hybrid' ? false : undefined,
              onlyPass: pass.ruleId,
            },
          );
          rasterPixels += result.width * result.height;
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
      if (mode !== 'raster') {
        const emitted = emitVectors(pass.items, pass.style, {
          closedFlags: flagsFor(resolveFillOverride(pass.style)),
          skip: symbols.skip,
          fills: mode === 'vector',
          text: mode === 'vector',
          gs: localGs,
          fonts,
          grade,
        });
        vectorRuns += emitted.runs;
        content.push(...emitted.lines);
      }

      if (content.length === 0) continue;
      const name = `Fm${formSeq++}`;
      pageXObjects.set(
        name,
        ctx.register(
          ctx.flateStream(content.join('\n'), {
            Type: 'XObject',
            Subtype: 'Form',
            FormType: 1,
            BBox: ctx.obj([0, 0, W, H]),
            // The transparency group is what makes the group's `/ca` behave
            // like the renderer's pass buffer instead of fading each path on
            // its own.
            Group: ctx.obj({ Type: 'Group', S: 'Transparency', CS: 'DeviceRGB' }),
            Resources: ctx.obj({
              XObject: dictOf(ctx, localXObjects),
              ExtGState: localGs.dict(),
              Font: fontDict(),
              ProcSet: ctx.obj(['PDF', 'Text', 'ImageC', 'ImageB']),
            }),
          }),
        ),
      );
      // Each pass composites with *its own* opacity and blend — a rule can
      // override both, and the renderer gives it its own buffer for exactly
      // that reason.
      drawn.push({ name, opacity: pass.style.opacity, blend: layerBlend(pass.style) });
    }

    const index = ocgs.length;
    const ocgRef = ctx.register(
      ctx.obj({ Type: 'OCG', Name: PDFHexString.fromText(layer.name) }),
    );
    ocgs.push({ ref: ocgRef, on });
    layerNames.push(layer.name);
    properties.set(`oc${index}`, ocgRef);

    if (drawn.length > 0) {
      body.push(`/OC /oc${index} BDC`);
      for (const form of drawn) {
        const stateName = gs.get({
          ca: clamp01(form.opacity),
          CA: clamp01(form.opacity),
          BM: pdfBlend(form.blend),
        });
        body.push('q', `/${stateName} gs`, `/${form.name} Do`, 'Q');
      }
      body.push('EMC');
    }

    report.push({
      id: layerId,
      name: layer.name,
      mode: combineModes(modes),
      on,
      vectorRuns,
      rasterPixels,
    });
  }

  /* ---- annotations --------------------------------------------------- */
  // North arrow, scale bar and legend, in their own optional-content group so a
  // CAD user can switch the presentation furniture off and keep the drawing.
  // Everything but the legend chips is live vector; a chip that shows a
  // procedural texture or a tree sprite goes out as a small raster, and a flat
  // one as a plain rectangle.
  const annotations = buildAnnotations(doc, project);
  const annotationShapeList: AnnotShape[] = [
    ...annotations.legend,
    ...annotations.scaleBar,
    ...annotations.north,
    ...annotations.labels,
  ];
  let annotationRuns = 0;
  if (annotationShapeList.length > 0) {
    throwIfAborted(options.signal);
    const swatchAssets: SwatchAssets = await loadSwatchAssets(
      annotations.entries.filter((e) => !swatchIsFlat(e)),
      Math.max(2, dpi / 72),
    );
    const localXObjects = new Map<string, PDFRef>();
    const localGs = new ExtGStates(ctx);
    let swatchSeq = 0;
    const content = emitAnnotations(annotationShapeList, {
      gs: localGs,
      font: fonts.sans,
      fontRes: FONT_RES.sans,
      addSwatch(swatch) {
        if (swatchIsFlat(swatch.entry)) return null;
        const canvas = renderSwatchCanvas(swatch, swatchAssets, Math.max(4, dpi / 24));
        if (!canvas) return null;
        const ref = addAlphaImage(pdf, canvas);
        if (!ref) return null;
        const name = `Sw${swatchSeq++}`;
        localXObjects.set(name, ref);
        return name;
      },
    });
    annotationRuns = content.length;
    if (content.length > 0) {
      const name = `Fm${formSeq++}`;
      pageXObjects.set(
        name,
        ctx.register(
          ctx.flateStream(content.join('\n'), {
            Type: 'XObject',
            Subtype: 'Form',
            FormType: 1,
            BBox: ctx.obj([0, 0, W, H]),
            Group: ctx.obj({ Type: 'Group', S: 'Transparency', CS: 'DeviceRGB' }),
            Resources: ctx.obj({
              XObject: dictOf(ctx, localXObjects),
              ExtGState: localGs.dict(),
              Font: fontDict(),
              ProcSet: ctx.obj(['PDF', 'Text', 'ImageC', 'ImageB']),
            }),
          }),
        ),
      );
      const index = ocgs.length;
      const ocgRef = ctx.register(
        ctx.obj({ Type: 'OCG', Name: PDFHexString.fromText(ANNOTATION_LAYER_NAME) }),
      );
      ocgs.push({ ref: ocgRef, on: true });
      layerNames.push(ANNOTATION_LAYER_NAME);
      properties.set(`oc${index}`, ocgRef);
      body.push(`/OC /oc${index} BDC`, 'q', `/${name} Do`, 'Q', 'EMC');
      report.push({
        id: ANNOTATION_LAYER_ID,
        name: ANNOTATION_LAYER_NAME,
        mode: 'vector',
        on: true,
        vectorRuns: annotationRuns,
        rasterPixels: 0,
      });
    }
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
      Font: fontDict(),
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
 * One paint pass of a layer: the base style, or one of its colour sub-rules.
 *
 * The renderer expands a styled layer exactly this way
 * (`engine/renderer.ts#passesFor`), and the export has to follow it or every
 * rule is silently dropped — the pond loses its water texture, the streams come
 * out as raw CAD blue, the field hatch loses its own stroke colour. Each pass is
 * classified, rastered and emitted on its own, so a layer whose *rule* asks for
 * a texture keeps the rest of its linework live vector.
 */
export interface PdfLayerPass {
  /** `null` for the base pass, otherwise the rule's id. */
  ruleId: string | null;
  style: LayerStyle;
  items: PlanItem[];
}

/** Split a layer into its passes, base first, then one per rule in rule order. */
export function layerPasses(style: LayerStyle, items: readonly PlanItem[]): PdfLayerPass[] {
  const rules = layerRules(style);
  if (rules.length === 0) {
    return [{ ruleId: null, style, items: items.slice() }];
  }
  const byRule = new Map<string, PlanItem[]>();
  for (const rule of rules) byRule.set(rule.id, []);
  const base: PlanItem[] = [];
  for (const item of items) {
    const rule = firstMatchingRule(item, rules);
    if (rule) byRule.get(rule.id)?.push(item);
    else base.push(item);
  }
  const passes: PdfLayerPass[] = [];
  // The base pass must not carry the rules it was split by, or a re-entrant
  // reader would split it a second time.
  if (base.length > 0) passes.push({ ruleId: null, style: { ...style, rules: [] }, items: base });
  for (const rule of rules) {
    const ruleItems = byRule.get(rule.id) ?? [];
    if (ruleItems.length === 0) continue;
    const ruleStyle = ruleLayerStyle(style, rule);
    // A muted rule hides the items it claimed rather than handing them back.
    if (!ruleStyle.visible || ruleStyle.opacity <= 0) continue;
    passes.push({ ruleId: rule.id, style: ruleStyle, items: ruleItems });
  }
  return passes;
}

/** The one mode that describes a whole layer, for the report. */
function combineModes(modes: readonly LayerMode[]): LayerMode {
  if (modes.length === 0) return 'vector';
  if (modes.every((m) => m === 'vector')) return 'vector';
  if (modes.every((m) => m === 'raster')) return 'raster';
  return 'hybrid';
}

/**
 * Per-layer effects are defined over the layer's *composited alpha* — feather
 * blurs the silhouette, the shadows are offset copies of it — and no PDF
 * operator reproduces that, so those layers go out as one image. Textures and
 * tree sprites only need the painted areas rasterised, which leaves their
 * strokes free to stay vectors.
 *
 * `clipped` marks a pass the project's site-boundary clip masks. A clip is also
 * mask algebra over the composite, so it forces the same raster treatment —
 * without it a flat-coloured layer would go out as vectors and reappear in the
 * PDF spilling past the boundary it is cut to on screen.
 */
export function classifyLayer(
  style: LayerStyle,
  items: readonly PlanItem[],
  clipped = false,
): LayerMode {
  if (layerHasEffects(style.effects)) return 'raster';
  if (clipped) return 'raster';
  if (style.fill.mode === 'texture' || style.fill.mode === 'pattern') return 'hybrid';
  if (style.symbols.mode !== 'none') return 'hybrid';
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

/** The standard-14 faces `TextStyle.fontFamily` selects between. */
export interface FontSet {
  sans: PDFFont;
  serif: PDFFont;
  mono: PDFFont;
}

/** `TextStyle.fontFamily` → the resource name written next to the face. */
const FONT_RES: Record<keyof FontSet, string> = { sans: 'F1', serif: 'F2', mono: 'F3' };

interface EmitOptions {
  /**
   * Closure flags at the tolerance this style's {@link FillOverride} wants —
   * the tight pass normally, the 2 pt-gap pass under `'closed'`.
   */
  closedFlags: Uint8Array;
  skip: ReadonlySet<number>;
  /** Emit fills (false when a raster already carries them). */
  fills: boolean;
  text: boolean;
  gs: ExtGStates;
  fonts: FontSet;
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
  const fillOverride = resolveFillOverride(style);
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
        if (wantsStyledFill(item, closed, fillOverride)) {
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

/**
 * `engine/layerPaint.ts#wantsStyledFill` — including the {@link FillOverride}.
 *
 * `'all'` fills every stroked path (`ctx.fill()` auto-closes, so an open
 * road-buffer polyline fills as the corridor it outlines, and `f` does the same
 * in PDF); `'closed'` widens the closure tolerance, which the caller has
 * already applied by handing over the loose flags.
 */
function wantsStyledFill(item: PlanItem, closed: boolean, override: FillOverride): boolean {
  if (item.kind === 'fill' || item.kind === 'fillstroke') return true;
  if (item.kind !== 'stroke') return false;
  if (override === 'all') return true;
  return closed;
}

/** The engine's own squeeze clamp (`engine/layerPaint.ts`). */
const MIN_SQUEEZE = 0.5;
const MAX_SQUEEZE = 2;

/**
 * Labels, as real PDF text in a standard-14 face.
 *
 * Core deliberately keeps no font programs (CONTRACTS §3), so the string is
 * re-set in a standard face and horizontally squeezed to the advance width the
 * original glyph run occupied — the same trick the canvas renderer plays, so
 * the label lands where CAD put it whatever face is substituted.
 *
 * Paint comes from `style.text`, exactly as `engine/layerPaint.ts#paintText`
 * resolves it: `visible`, `mode`, `color`, `opacity`, `fontFamily`, `sizeScale`
 * and the `halo` all apply, and the run is written under its **full glyph
 * transform** (`PlanTextInfo.matrix`) so a rotated CAD label stays rotated —
 * unless `upright` asks for the rotation to be dropped, which is the one place
 * the two may legitimately differ from the source.
 *
 * The page CTM is `1 0 0 -1 0 H`, i.e. y-down, while PDF glyph space is y-up:
 * that is why the matrix's `c`/`d` column is negated on the way out.
 */
function emitText(
  lines: string[],
  items: readonly PlanItem[],
  style: LayerStyle,
  opts: EmitOptions,
): number {
  const text = style.text;
  if (!text || !text.visible || text.opacity <= 0) return 0;

  const sizeScale = text.sizeScale > 0 ? text.sizeScale : 1;
  const family: keyof FontSet =
    text.fontFamily === 'serif' ? 'serif' : text.fontFamily === 'mono' ? 'mono' : 'sans';
  const font = opts.fonts[family];
  const res = FONT_RES[family];
  const halo = text.halo;
  const haloOn = halo?.enabled === true && halo.width > 0 && halo.opacity > 0;

  let runs = 0;
  for (const item of items) {
    const info = item.text;
    if (!info || !info.str || !info.matrix) continue;
    const color =
      text.mode === 'source' ? (item.fillColor ?? item.strokeColor ?? text.color) : text.color;
    if (!color) continue;
    const alpha = (text.mode === 'source' ? item.fillAlpha : 1) * text.opacity;
    if (alpha <= 0) continue;
    const str = toWinAnsi(info.str);
    if (!str) continue;

    const m = info.matrix;
    // Horizontal squeeze in em units, so it is independent of the font size.
    let squeeze = 1;
    if (info.width > 0 && info.fontSize > 0) {
      try {
        const measuredEm = font.widthOfTextAtSize(str, 1);
        const ratio = info.width / info.fontSize / measuredEm;
        if (Number.isFinite(ratio) && ratio > 0) {
          squeeze = Math.min(MAX_SQUEEZE, Math.max(MIN_SQUEEZE, ratio));
        }
      } catch {
        /* an unmeasurable string still gets written, at its natural width */
      }
    }

    const kx = sizeScale * squeeze;
    const ky = sizeScale;
    let a = m[0] * kx;
    let b = m[1] * kx;
    let c = m[2] * ky;
    let d = m[3] * ky;
    if (text.upright) {
      // Keep the run's size and handedness, drop its rotation/skew — the
      // baseline origin is untouched, so the label stays put.
      const flip = m[0] * m[3] - m[1] * m[2] < 0 ? -1 : 1;
      a = Math.hypot(m[0], m[1]) * kx;
      b = 0;
      c = 0;
      d = Math.hypot(m[2], m[3]) * ky * flip;
    }
    if (!Number.isFinite(a) || !Number.isFinite(d) || (a === 0 && b === 0)) continue;

    // `Tf` keeps the authored size so a reader still reports it; the text
    // matrix carries what is left of the transform.
    const size = Math.max(info.fontSize, 0.01);
    const tm = `${num(a / size)} ${num(b / size)} ${num(-c / size)} ${num(-d / size)} ${num(m[4])} ${num(m[5])}`;
    const setup = [`/${res} ${num(size)} Tf`, `${tm} Tm`];
    const show = `${winAnsiHex(str)} Tj`;

    if (haloOn) {
      // The halo is a stroke *behind* the glyphs. A stroked glyph outline is
      // scaled by the text matrix, so a page-pt width has to be divided by that
      // matrix's own scale — the same conversion the canvas path makes.
      const unit = Math.sqrt(Math.abs(a * d - b * c)) || 1;
      lines.push(
        // The halo repeats the string, so mark it as decoration: a conforming
        // consumer (Acrobat's reflow, a screen reader) reads the label once.
        '/Artifact BMC',
        'q',
        `/${opts.gs.get({ CA: clamp01(halo.opacity * text.opacity) })} gs`,
        `${rgOps(opts.grade(halo.color))} RG`,
        `${num(Math.max(halo.width / unit, 1e-4))} w`,
        '1 J',
        '1 j',
        'BT',
        '1 Tr', // stroke only
        ...setup,
        show,
        'ET',
        'Q',
        'EMC',
      );
      runs++;
    }

    lines.push(
      'q',
      `/${opts.gs.get({ ca: clamp01(alpha) })} gs`,
      `${rgOps(opts.grade(color))} rg`,
      'BT',
      ...setup,
      show,
      'ET',
      'Q',
    );
    runs++;
  }
  return runs;
}


/* ------------------------------------------------------------------ */
/* Annotations                                                         */
/* ------------------------------------------------------------------ */

export interface AnnotationEmitOptions {
  gs: ExtGStates;
  /** Standard-14 Helvetica; annotations are always set in the sans face. */
  font: PDFFont;
  /** Its resource name (`F1`). */
  fontRes: string;
  /**
   * Register one legend chip as an image XObject and return its resource name,
   * or `null` when there is no canvas to render it on (the Node harness) — in
   * which case the chip falls back to a flat rectangle.
   */
  addSwatch(swatch: AnnotSwatch): string | null;
}

/**
 * Ascender / em-box-middle offsets above the alphabetic baseline, in em.
 *
 * Canvas resolves `textBaseline` from the loaded font's own metrics; pdf-lib
 * cannot, so `'top'` and `'middle'` are approximated. Helvetica's ascender is
 * 0.718 em and its descender 0.207, which puts the em-box middle a shade over a
 * quarter of an em above the baseline. Being a point out on a legend row is
 * invisible; being unable to write the row at all would not be.
 */
const TEXT_ASCENT = 0.73;
const TEXT_MIDDLE = 0.32;

/**
 * The annotation IR as PDF operators.
 *
 * Written into the page's own y-down space (the content stream opens with
 * `1 0 0 -1 0 H cm`), so every page-pt coordinate goes out unchanged and the
 * text matrix carries the counter-flip. Colours are **not** graded: the
 * renderer draws annotations after the post grade, and the file has to match.
 */
export function emitAnnotations(
  shapes: readonly AnnotShape[],
  opts: AnnotationEmitOptions,
): string[] {
  const out: string[] = [];
  for (const shape of shapes) {
    switch (shape.kind) {
      case 'poly': {
        if (shape.points.length < 4) break;
        const ops: string[] = [`${num(shape.points[0])} ${num(shape.points[1])} m`];
        for (let i = 2; i < shape.points.length; i += 2) {
          ops.push(`${num(shape.points[i])} ${num(shape.points[i + 1])} l`);
        }
        if (shape.closed) ops.push('h');
        paintOps(out, ops, shape, opts);
        break;
      }
      case 'circle':
        paintOps(out, circleOps(shape.cx, shape.cy, shape.r), shape, opts);
        break;
      case 'rect':
        paintOps(out, rectOps(shape.x, shape.y, shape.w, shape.h, shape.radius ?? 0), shape, opts);
        break;
      case 'text':
        emitAnnotationText(out, shape, opts);
        break;
      case 'swatch': {
        const name = opts.addSwatch(shape);
        if (name) {
          out.push(
            'q',
            `/${opts.gs.get({ ca: clamp01(shape.alpha ?? 1) })} gs`,
            // A raster is placed from its lower-left corner and the page space
            // is y-down, so the height is negated and the origin is the bottom.
            `${num(shape.w)} 0 0 ${num(-shape.h)} ${num(shape.x)} ${num(shape.y + shape.h)} cm`,
            `/${name} Do`,
            'Q',
          );
        } else {
          paintOps(
            out,
            rectOps(shape.x, shape.y, shape.w, shape.h, 0),
            {
              fill: swatchFallbackColor(shape.entry),
              stroke: shape.borderColor,
              width: Math.max(0.25, shape.h * 0.05),
              alpha: shape.alpha,
            },
            opts,
          );
        }
        break;
      }
    }
  }
  return out;
}

interface AnnotInkLike {
  fill?: string | null;
  stroke?: string | null;
  width?: number;
  alpha?: number;
  dash?: number[];
}

function paintOps(
  out: string[],
  path: readonly string[],
  ink: AnnotInkLike,
  opts: AnnotationEmitOptions,
): void {
  const hasFill = Boolean(ink.fill);
  const hasStroke = Boolean(ink.stroke) && (ink.width ?? 0) > 0;
  if (!hasFill && !hasStroke) return;
  const alpha = clamp01(ink.alpha ?? 1);
  out.push('q', `/${opts.gs.get({ ca: alpha, CA: alpha })} gs`);
  if (hasFill) out.push(`${rgOps(parseHex(ink.fill as string))} rg`);
  if (hasStroke) {
    out.push(`${rgOps(parseHex(ink.stroke as string))} RG`, `${num(ink.width ?? 0.5)} w`);
    if (ink.dash && ink.dash.length > 0) {
      out.push(`[${ink.dash.map((d) => num(d)).join(' ')}] 0 d`);
    }
  }
  out.push(...path, hasFill && hasStroke ? 'B' : hasFill ? 'f' : 'S', 'Q');
}

function emitAnnotationText(
  out: string[],
  shape: Extract<AnnotShape, { kind: 'text' }>,
  opts: AnnotationEmitOptions,
): void {
  const str = toWinAnsi(shape.text);
  if (!str) return;
  const size = Math.max(0.01, shape.size);
  let width = 0;
  try {
    width = opts.font.widthOfTextAtSize(str, size);
  } catch {
    width = str.length * size * 0.55;
  }
  // The IR anchors text the way Canvas does; PDF only knows a baseline origin.
  const dx = shape.align === 'center' ? -width / 2 : shape.align === 'right' ? -width : 0;
  const dy =
    shape.baseline === 'top'
      ? size * TEXT_ASCENT
      : shape.baseline === 'middle'
        ? size * TEXT_MIDDLE
        : 0;
  const theta = ((shape.rotation ?? 0) * Math.PI) / 180;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  const x = shape.x + dx * cos - dy * sin;
  const y = shape.y + dx * sin + dy * cos;
  const alpha = clamp01(shape.alpha ?? 1);
  const halo = shape.halo;
  if (halo && halo.width > 0) {
    // Text rendering mode 1 = stroke only. Emitted as its own run *underneath*
    // the fill, so the halo behaves exactly as the canvas one does: a stroke
    // straddles the glyph outline, so the width is doubled to leave `width` pt
    // of visible paper.
    out.push(
      'q',
      `/${opts.gs.get({ ca: alpha, CA: alpha })} gs`,
      `${rgOps(parseHex(halo.color))} RG`,
      `${num(halo.width * 2)} w`,
      '1 j',
      'BT',
      '1 Tr',
      `/${opts.fontRes} ${num(size)} Tf`,
      `${num(cos)} ${num(sin)} ${num(sin)} ${num(-cos)} ${num(x)} ${num(y)} Tm`,
      `${winAnsiHex(str)} Tj`,
      'ET',
      'Q',
    );
  }
  out.push(
    'q',
    `/${opts.gs.get({ ca: alpha })} gs`,
    `${rgOps(parseHex(shape.color))} rg`,
    'BT',
    `/${opts.fontRes} ${num(size)} Tf`,
    // `-c -d` is the page CTM's y-flip undone for the glyph box, exactly as
    // `emitText` does it for the drawing's own labels.
    `${num(cos)} ${num(sin)} ${num(sin)} ${num(-cos)} ${num(x)} ${num(y)} Tm`,
    `${winAnsiHex(str)} Tj`,
    'ET',
    'Q',
  );
}

/** Circle as four cubic arcs. */
function circleOps(cx: number, cy: number, r: number): string[] {
  const k = r * 0.5522847498307936;
  return [
    `${num(cx + r)} ${num(cy)} m`,
    `${num(cx + r)} ${num(cy + k)} ${num(cx + k)} ${num(cy + r)} ${num(cx)} ${num(cy + r)} c`,
    `${num(cx - k)} ${num(cy + r)} ${num(cx - r)} ${num(cy + k)} ${num(cx - r)} ${num(cy)} c`,
    `${num(cx - r)} ${num(cy - k)} ${num(cx - k)} ${num(cy - r)} ${num(cx)} ${num(cy - r)} c`,
    `${num(cx + k)} ${num(cy - r)} ${num(cx + r)} ${num(cy - k)} ${num(cx + r)} ${num(cy)} c`,
    'h',
  ];
}

function rectOps(x: number, y: number, w: number, h: number, radius: number): string[] {
  const r = Math.max(0, Math.min(radius, Math.min(Math.abs(w), Math.abs(h)) / 2));
  if (r === 0) return [`${num(x)} ${num(y)} ${num(w)} ${num(h)} re`];
  const k = r * 0.5522847498307936;
  const x1 = x + w;
  const y1 = y + h;
  return [
    `${num(x + r)} ${num(y)} m`,
    `${num(x1 - r)} ${num(y)} l`,
    `${num(x1 - r + k)} ${num(y)} ${num(x1)} ${num(y + r - k)} ${num(x1)} ${num(y + r)} c`,
    `${num(x1)} ${num(y1 - r)} l`,
    `${num(x1)} ${num(y1 - r + k)} ${num(x1 - r + k)} ${num(y1)} ${num(x1 - r)} ${num(y1)} c`,
    `${num(x + r)} ${num(y1)} l`,
    `${num(x + r - k)} ${num(y1)} ${num(x)} ${num(y1 - r + k)} ${num(x)} ${num(y1 - r)} c`,
    `${num(x)} ${num(y + r)} l`,
    `${num(x)} ${num(y + r - k)} ${num(x + r - k)} ${num(y)} ${num(x + r)} ${num(y)} c`,
    'h',
  ];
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

/**
 * WinAnsi's 0x80–0x9F block, which Unicode puts far away from its byte value.
 * Everything else WinAnsi encodes sits at its own code point.
 */
const WIN_ANSI_HIGH: Record<string, number> = {
  '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85,
  '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89, 'Š': 0x8a,
  '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e, '‘': 0x91, '’': 0x92,
  '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97,
  '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c,
  'ž': 0x9e, 'Ÿ': 0x9f,
};

/** The WinAnsi byte for a character, or `undefined` if it has none. */
function winAnsiByte(ch: string): number | undefined {
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 32 && code <= 126) return code;
  // 0xAD is the soft hyphen: encodable, but it prints as nothing useful.
  if (code >= 0xa0 && code <= 0xff && code !== 0xad) return code;
  return WIN_ANSI_HIGH[ch];
}

/** Strip the combining marks a NFD decomposition exposes. */
function foldAccents(ch: string): string {
  return ch
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function isPlainAscii(s: string): boolean {
  if (s.length === 0) return false;
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code > 126) return false;
  }
  return true;
}

/**
 * Fold a label into WinAnsi — the only encoding the standard-14 faces carry.
 *
 * Two rules, in order:
 *
 *  1. **A letter that folds to ASCII, folds.** Slovenian č/š/ž become c/s/z, the
 *     way they always have: a label half-transliterated (`plošcad`) reads as a
 *     bug, where `ploscad` reads as a transliteration.
 *  2. **Anything else WinAnsi can hold, survives.** That is the half this used
 *     to throw away, and it is the half where dropping a character changes the
 *     *meaning* rather than the spelling: `±0.5 m` became `0.5 m`, `120 m²`
 *     became `120 m`, `Ø 300` became `300`, `45°` became `45`. On a survey or
 *     landscape sheet those are the annotations that matter most.
 *
 * What WinAnsi cannot hold at all (the prime `′`, CJK, …) is dropped rather than
 * letting the font embedder throw halfway through an export.
 *
 * The alternative to rule 1 is embedding a Unicode-capable face through
 * `pdf-lib`'s fontkit registration, which would set `ploščad` rather than
 * transliterate it. It is not done here, and the reason is the artifact rather
 * than the code: the exporter has no network, so a face would have to be
 * committed to the repo and inlined into the bundle — a few hundred KB of TTF
 * plus `@pdf-lib/fontkit` — to serve the handful of accented letters a CAD
 * label carries. Rule 2 is what actually made the labels wrong; rule 1 makes
 * them differently spelled. If the Slovenian spelling has to be exact, that is
 * the change to make, and this function is the only thing standing in its way.
 *
 * The result is still a Unicode string — `pdf-lib` measures it, and
 * {@link winAnsiHex} turns it into the bytes the content stream carries.
 */
export function toWinAnsi(s: string): string {
  let out = '';
  for (const ch of s) {
    const folded = foldAccents(ch);
    if (isPlainAscii(folded)) {
      out += folded;
      continue;
    }
    if (winAnsiByte(ch) !== undefined) {
      out += ch;
      continue;
    }
    for (const f of folded) if (winAnsiByte(f) !== undefined) out += f;
  }
  return out.trim();
}

/**
 * A {@link toWinAnsi} string as a PDF hex string operand (`<48656c6c6f>`).
 *
 * Hex rather than a literal `(…)`: the WinAnsi bytes above 0x7F have no
 * portable literal spelling, and a hex string needs no escaping at all.
 */
export function winAnsiHex(s: string): string {
  let out = '';
  for (const ch of s) {
    const byte = winAnsiByte(ch);
    if (byte !== undefined) out += byte.toString(16).padStart(2, '0');
  }
  return `<${out}>`;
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
