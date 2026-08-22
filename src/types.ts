/**
 * Plan Render — shared type contracts.
 *
 * This file is the single source of truth every module compiles against:
 *   src/core/*    produces  PlanDocument
 *   src/engine/*  consumes  PlanDocument + Project  -> pixels
 *   src/ui/*      edits     Project
 *   src/assets/*  produces  textures + sprites consumed by the engine
 *
 * Nothing in here may import from any other module (keep it dependency-free)
 * so that parallel agents can rely on it without cycles.
 */

/* ------------------------------------------------------------------ */
/* Geometry                                                            */
/* ------------------------------------------------------------------ */

/** PDF/canvas affine matrix `[a, b, c, d, e, f]`. */
export type Matrix = readonly [number, number, number, number, number, number];

/** Axis-aligned rect in *page point* coordinates (y-down, origin = top-left). */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** `[x0, y0, x1, y1]` — used where a min/max pair is more convenient. */
export type Bounds = readonly [number, number, number, number];

/* ------------------------------------------------------------------ */
/* Path encoding                                                       */
/* ------------------------------------------------------------------ */

/**
 * Path commands, encoded into a flat `Float32Array` (`PathData`).
 *
 * Layout: `[cmd, ...args, cmd, ...args, ...]`
 *   MoveTo  (0): x y
 *   LineTo  (1): x y
 *   CurveTo (2): x1 y1 x2 y2 x y     (cubic bezier)
 *   QuadTo  (3): x1 y1 x y           (quadratic bezier)
 *   Close   (4): —
 *
 * A flat array is used instead of `{op,x,y}[]` because this sample plan holds
 * ~48k paths / millions of points; object-per-segment costs an order of
 * magnitude more memory and GC pressure. Use {@link buildPath2D} /
 * {@link toPathSegments} (src/core/path.ts) to consume it.
 *
 * All coordinates are already in **page point coordinates, y-down**
 * (the page CTM has been applied), so a `PathData` can be handed straight to
 * `Path2D` and drawn under a plain scale transform.
 */
export type PathData = Float32Array;

export const PathCmd = {
  MoveTo: 0,
  LineTo: 1,
  CurveTo: 2,
  QuadTo: 3,
  Close: 4,
} as const;
export type PathCmdValue = (typeof PathCmd)[keyof typeof PathCmd];

/** Readable segment form, produced on demand by `toPathSegments()`. */
export type PathSeg =
  | { op: 'M'; x: number; y: number }
  | { op: 'L'; x: number; y: number }
  | { op: 'C'; x1: number; y1: number; x2: number; y2: number; x: number; y: number }
  | { op: 'Q'; x1: number; y1: number; x: number; y: number }
  | { op: 'Z' };

/* ------------------------------------------------------------------ */
/* Document model (produced by src/core/pdfLayers.ts)                  */
/* ------------------------------------------------------------------ */

/** A PDF optional-content group (OCG), i.e. a CAD layer. */
export interface PlanLayer {
  /** pdf.js OCG object id, e.g. `"213R"`. Stable within one loaded document. */
  id: string;
  /** Human name from the PDF, e.g. `"vegetacija"`. May be duplicated. */
  name: string;
  /** Initial visibility from the PDF's default optional-content config. */
  visible: boolean;
  /** Index in `PlanDocument.layers` — also the default paint order. */
  order: number;
  /** Number of items in `PlanDocument.items` carrying this layer id. */
  itemCount: number;
}

/** Synthetic layer id for content that sits outside any `/OC … BDC` block. */
export const NO_LAYER = 'none' as const;

export type ItemKind = 'fill' | 'stroke' | 'fillstroke' | 'text' | 'image';

/** A near-circular closed subpath — the hook for tree-symbol replacement. */
export interface CircleInfo {
  cx: number;
  cy: number;
  /** Mean radius (page pt). */
  r: number;
  rx: number;
  ry: number;
  /** 0..1, how well the outline fits a circle (1 = perfect). */
  circularity: number;
}

/** One drawing operation extracted from the page content stream. */
export interface PlanItem {
  /** Position in the original content stream (paint order). */
  index: number;
  /** OCG id, or {@link NO_LAYER}. */
  layerId: string;
  kind: ItemKind;
  /** Flat path data in page pt, y-down. Empty for `text` / `image`. */
  path: PathData;
  /** Fill winding rule for `fill` / `fillstroke`. */
  fillRule: 'nonzero' | 'evenodd';
  /** `#rrggbb`, or null when the item does not fill. */
  fillColor: string | null;
  /** `#rrggbb`, or null when the item does not stroke. */
  strokeColor: string | null;
  /** Constant alpha from the graphics state (`ca` / `CA`). */
  fillAlpha: number;
  strokeAlpha: number;
  /** Stroke width already scaled into page pt (0 means "thinnest line"). */
  lineWidth: number;
  /** Dash pattern in page pt; empty = solid. */
  dash: number[];
  dashPhase: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  /** Tight-ish bbox in page pt (control-point hull for beziers). */
  bbox: Rect;
  /** True when `circle` is non-null. Convenience mirror for filtering. */
  isCircleLike: boolean;
  /** Set for near-circular closed paths (candidate tree canopies). */
  circle: CircleInfo | null;
  /** Only for `kind === 'text'`. */
  text?: PlanTextInfo;
  /** Only for `kind === 'image'`. */
  image?: PlanImageInfo;
}

export interface PlanTextInfo {
  str: string;
  /** Effective glyph height (em box) in page pt. */
  fontSize: number;
  /** Text baseline start point, page pt. Same as `matrix[4]` / `matrix[5]`. */
  x: number;
  y: number;
  /** Advance width in page pt. */
  width: number;
  fontName: string;
  /**
   * Full glyph transform for the run.
   *
   * Maps **canvas text space** — em = 1 unit, `+x` along the baseline, `+y`
   * *down* (Canvas convention, the opposite of PDF glyph space), origin at the
   * baseline start — onto page pt. It already carries the font size, the
   * horizontal scale `Th`, the text rise `Ts`, the text matrix `Tm` and the page
   * CTM, **including the y-flip correction**, so drawing with
   *
   * ```ts
   * ctx.transform(...compose(matrix, [1 / em, 0, 0, 1 / em, 0, 0]));
   * ctx.font = `${em}px …`;
   * ctx.fillText(str, 0, 0);
   * ```
   *
   * lands upright glyphs exactly where pdf.js paints them — rotation, skew and
   * mirroring included. Without it a label that CAD rotated or mirrored comes
   * out flipped, because the page CTM's own y-flip is otherwise applied to the
   * glyph box as well as to the baseline.
   */
  matrix: Matrix;
  /** Baseline direction in page space (y-down), radians. 0 = left-to-right. */
  angle: number;
  /** True when the run's transform mirrors the glyphs (negative determinant). */
  mirrored: boolean;
}

export interface PlanImageInfo {
  /** Source pixel dimensions, when known. */
  width: number;
  height: number;
  /** pdf.js object id, if the bitmap needs fetching later. */
  objId: string | null;
  isMask: boolean;
}

/** Page geometry, in points. */
export interface PageSize {
  width: number;
  height: number;
  /** `/Rotate` normalised to 0 | 90 | 180 | 270. */
  rotation: number;
}

/** Everything `src/core/pdfLayers.ts` hands to the engine. */
export interface PlanDocument {
  pageSize: PageSize;
  layers: PlanLayer[];
  items: PlanItem[];
  /** Lookup helper: layer id -> layer. */
  layerById: Map<string, PlanLayer>;
  /** Extraction diagnostics — surfaced by scripts/dump-layers.ts. */
  stats: PlanStats;
}

export interface PlanStats {
  /** Number of `/OC … BDC` blocks seen in the content stream. */
  ocBlocks: number;
  /** Ops in the operator list. */
  opCount: number;
  /** Items dropped because they were clip-only (`W n`) or empty. */
  skipped: number;
  /** Milliseconds spent extracting. */
  ms: number;
}

/* ------------------------------------------------------------------ */
/* Styling model (consumed by src/engine/*, edited by src/ui/*)        */
/* ------------------------------------------------------------------ */

/** Canvas/WebGL composite modes we support. Subset of `GlobalCompositeOperation`. */
export type BlendMode =
  | 'normal'
  | 'multiply'
  | 'screen'
  | 'overlay'
  | 'darken'
  | 'lighten'
  | 'color-burn'
  | 'color-dodge'
  | 'soft-light'
  | 'hard-light'
  | 'hue'
  | 'saturation'
  | 'color'
  | 'luminosity';

/**
 * Built-in procedural texture ids (see src/assets/textures.ts).
 * `sage` is the ground texture the reference render uses — see
 * `samples/STYLE-NOTE.md`, which is authoritative on the look.
 */
export const BUILTIN_TEXTURE_IDS = [
  'sage',
  'grass',
  'meadow',
  'sand',
  'water',
  'soil',
  'gravel',
  'paper',
  'concrete',
  'canopy',
  'moody-green',
] as const;

export type BuiltinTextureId = (typeof BUILTIN_TEXTURE_IDS)[number];

/**
 * An imported asset id: the literal prefix `custom:` plus the first 16 hex
 * digits of the SHA-256 of the source bytes.
 *
 * Content addressing is deliberate: a project file references art by hash, so
 * re-importing the same PNG on another machine resolves the same id, and two
 * projects that use the same image share one copy in IndexedDB. See
 * `src/assets/imported.ts`.
 */
export type CustomAssetId = `custom:${string}`;

/**
 * Either a built-in procedural recipe (see src/assets/textures.ts) or an
 * imported bitmap (`custom:<hash>`, see src/assets/imported.ts).
 * `sage` is the ground texture the reference render uses — see
 * `samples/STYLE-NOTE.md`, which is authoritative on the look.
 */
export type TextureId = BuiltinTextureId | CustomAssetId;

/**
 * How an imported bitmap is made to tile.
 *
 * * `'blend'` (default) — offset the image by half a tile in both axes, which
 *   moves the original (mismatched) borders into the middle of the tile and
 *   makes the new border a continuous slice of the interior, then heal the
 *   resulting cross seam with a feathered gradient correction. The wrap is
 *   seamless *by construction*; only the interior repair is approximate.
 * * `'mirror'` — mirror the image into all four quadrants. Always perfectly
 *   seamless, at the cost of visible bilateral symmetry.
 * * `'none'` — use the image as-is (right for art that already tiles).
 */
export type SeamlessMode = 'mirror' | 'blend' | 'none';

/** A texture imported by the user, as listed by the picker. */
export interface TextureRef {
  /** `custom:<sha256-16>`. */
  id: CustomAssetId;
  /** The full hex hash the id is derived from. */
  hash: string;
  /** User-facing name (defaults to the file name). */
  name: string;
  seamless: SeamlessMode;
  /** Edge length of the stored, power-of-two, tileable version. */
  size: number;
  /** `Date.now()` at import. */
  createdAt: number;
}

/** A set of imported top-down sprites, as listed by the Symbols picker. */
export interface SpriteSetRef {
  id: CustomAssetId;
  hash: string;
  name: string;
  /** Number of sprites in the set. */
  count: number;
  createdAt: number;
}

/**
 * Built-in vector hatch families (see src/assets/patterns.ts).
 *
 * `ansi31` / `ansi37` are the two CAD hatches everyone recognises — 45° lines
 * and 45°/135° cross-hatch — offered as their own ids so a preset can name them
 * without spelling out angles.
 */
export type HatchPatternId =
  | 'lines'
  | 'crosshatch'
  | 'dots'
  | 'grid'
  | 'brick'
  | 'ansi31'
  | 'ansi37';

/**
 * A procedural vector hatch, drawn as a repeating tile anchored to **page
 * coordinates** (exactly like a texture fill), so it neither swims when the view
 * zooms nor changes density between the preview and a 200 dpi export.
 *
 * Everything is in page pt. The ink colour is {@link FillStyle.color}, the
 * overall alpha is {@link FillStyle.opacity} and the composite is
 * {@link FillStyle.blend} — a pattern reuses the fill's own knobs rather than
 * duplicating them, and {@link FillStyle.scale} multiplies {@link spacing} the
 * same way it scales a texture tile.
 */
export interface PatternStyle {
  id: HatchPatternId;
  /** Distance between hatch lines / lattice pitch, page pt. */
  spacing: number;
  /** Line weight, or dot radius for `'dots'`, page pt. */
  weight: number;
  /** Angle of the primary line set, degrees. Added to {@link FillStyle.rotation}. */
  angle: number;
  /**
   * Draw a second, crossing line set (`'lines'` only — `'crosshatch'`,
   * `'grid'` and `'ansi37'` are already crossed).
   */
  cross: boolean;
  /** Angle of the second set, degrees, *relative* to {@link angle}. */
  crossAngle: number;
  /** Ink for the second set. `null` reuses {@link FillStyle.color}. */
  crossColor: string | null;
  /** Solid wash painted behind the hatch. `null` = transparent. */
  background: string | null;
  /** 0..1 alpha of {@link background}. */
  backgroundOpacity: number;
}

export interface FillStyle {
  /**
   * `'none'` keeps the PDF's own paint; `'color'` is a flat fill; `'texture'` is
   * a procedural bitmap tile; `'pattern'` is a procedural **vector hatch**
   * (see {@link PatternStyle}).
   */
  mode: 'none' | 'color' | 'texture' | 'pattern';
  /**
   * `#rrggbb`. The flat fill when `mode==='color'`, the tint over a texture, and
   * the ink colour of a `'pattern'` hatch.
   */
  color: string;
  textureId: TextureId;
  /** Texture tile scale multiplier (1 = native tile size); also scales hatch spacing. */
  scale: number;
  /** Texture rotation, degrees; added to the hatch angle for `'pattern'`. */
  rotation: number;
  /** 0..1. */
  opacity: number;
  blend: BlendMode;
  /** 0..1 strength of `color` tinting applied over a texture. */
  tint: number;
  /**
   * Additive: the hatch definition used when `mode === 'pattern'`.
   * Unset reads as `defaultPattern()` (src/core/project.ts).
   */
  pattern?: PatternStyle;
  /**
   * Additive: *how* {@link tint} applies `color` to the texture.
   *
   * * `'palette'` (default when unset) — re-tint every texel the way
   *   `src/assets/raster.ts#retint` re-tints a recipe's palette: the target
   *   colour's hue/saturation/**lightness** are adopted while each texel keeps
   *   its own offset from the tile's mean colour. Tinting towards white
   *   therefore lightens the texture and keeps its contrast, which the old path
   *   could not do.
   * * `'hue'` — the original behaviour: a Canvas `'color'` composite, i.e. a
   *   hue/saturation replace that preserves luminance. Tinting towards white
   *   just desaturates. Kept because presets were authored against it.
   */
  tintMode?: 'palette' | 'hue';
}

export interface StrokeStyle {
  enabled: boolean;
  color: string;
  /** Page pt. `0` = hairline (1 device px). */
  width: number;
  /** Page pt; empty = solid. */
  dash: number[];
  opacity: number;
  blend: BlendMode;
  /** When true, use the width recorded in the PDF instead of `width`. */
  useSourceWidth: boolean;
  /**
   * Additive (engine): where the stroke colour comes from.
   *
   * `'source'` keeps the item's own PDF `strokeColor` (falling back to `color`
   * when the item has none); `'color'` always overrides with `color`.
   *
   * When **unset** the engine infers it: `color` still at the `defaultStroke()`
   * value `#000000` reads as `'source'` (so an un-styled project reproduces the
   * PDF), anything else reads as `'color'` (so a preset that only names a colour
   * just works). Set it explicitly to force black.
   */
  mode?: 'source' | 'color';
}

export interface ShadowStyle {
  enabled: boolean;
  /** Page pt. */
  blur: number;
  offsetX: number;
  offsetY: number;
  color: string;
  opacity: number;
}

export interface EffectStyle {
  /** Gaussian blur applied to the layer's alpha edge, page pt. 0 = off. */
  feather: number;
  innerShadow: ShadowStyle;
  dropShadow: ShadowStyle;
  /** 0..1 monochrome noise mixed into the layer. */
  grain: number;
  /** Grain granularity in page pt (1 = per-pixel-ish). */
  grainScale: number;
}

/** Procedural sprite families (see src/assets/sprites.ts). */
export const BUILTIN_SPRITE_SET_IDS = ['broadleaf', 'conifer', 'olive', 'shrub', 'mixed'] as const;

export type BuiltinSpriteSetId = (typeof BUILTIN_SPRITE_SET_IDS)[number];

/**
 * A procedural family, or an imported set of top-down PNGs
 * (`custom:<hash>`, see src/assets/imported.ts).
 */
export type SpriteSetId = BuiltinSpriteSetId | CustomAssetId;

export interface SymbolStyle {
  /**
   * `'trees'` replaces circle-like outlines with sprites (one sprite per CAD
   * circle); `'forest'` scatters sprites *inside* closed non-circular fill
   * polygons, which is how a merged tree belt becomes a canopy cluster.
   */
  mode: 'none' | 'trees' | 'forest';
  spriteSet: SpriteSetId;
  /** Multiplier applied to the detected circle radius. */
  scale: number;
  /** 0..1 random size variation. */
  scaleJitter: number;
  /** 0..1 random rotation amount (1 = full 360°). */
  rotationJitter: number;
  /** Random position wobble, fraction of radius. */
  positionJitter: number;
  shadow: ShadowStyle;
  /** Deterministic RNG seed so re-renders are stable. */
  seed: number;
  /**
   * `'trees'`: only replace circles whose radius is within these page-pt bounds.
   * `'forest'`: the canopy radius range the scatter draws from.
   */
  minRadius: number;
  maxRadius: number;
  /** When set, only circles whose source fill matches one of these `#rrggbb`. */
  colorFilter: string[] | null;
  /**
   * Additive (engine): how round a closed outline has to be for `'trees'` mode
   * to claim it, 0..1.
   *
   * `src/core` pre-flags outlines at 0.9 (`PlanItem.isCircleLike`). Real CAD
   * vegetation is often a hand-drawn wobbly crown rather than a true circle —
   * the sample has 292 exact circles and another 798 blobs at circularity
   * 0.6–0.8 — so anything below 0.9 re-runs `detectCircle` at this threshold.
   */
  minCircularity: number;
  /**
   * `'forest'`: canopy spacing, as `meanRadius × 2 ÷ density`. 1 puts crowns
   * just touching, >1 overlaps them into a closed canopy.
   */
  density: number;
  /** `'forest'`: ignore polygons whose area is below this, page pt². */
  minArea: number;
  /**
   * `'forest'`: opacity of the shadow-coloured wash painted inside the polygon
   * before the canopies — the forest floor showing through the gaps.
   */
  floorOpacity: number;
}

/**
 * Recursive partial. `undefined` means "leave this alone"; arrays replace
 * wholesale. This is the shape of a sparse preset patch (`Preset.layers`) and
 * of a sub-rule's style override ({@link LayerRule.style}).
 */
export type DeepPartial<T> = T extends (infer U)[]
  ? U[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

/**
 * Which stroke-only paths a styled fill is allowed to fill.
 *
 * * `'source'` (default) — only what the PDF itself filled, plus stroke-only
 *   paths that already enclose an area (an explicit `h`, or a last point that
 *   lands back on the first). This is what keeps 43k open hatch segments from
 *   being filled with garbage.
 * * `'closed'` — also fill stroke-only paths whose subpath endpoints are within
 *   {@link CLOSE_TOLERANCE_PT} of each other. CAD polygons are routinely written
 *   out with a sliver of a gap.
 * * `'all'` — fill every stroke-only path, auto-closing open polylines (canvas
 *   `fill()` closes each subpath implicitly). Turns an open road-buffer
 *   centreline into a filled corridor.
 */
export type FillOverride = 'source' | 'closed' | 'all';

/** Endpoint gap, in page pt, that {@link FillOverride} `'closed'` treats as closed. */
export const CLOSE_TOLERANCE_PT = 2;

/**
 * Default {@link RuleMatch.tolerance}: 0..1 as a fraction of the RGB cube's
 * diagonal, so 0.08 is "visibly the same colour" without merging the sample's
 * two greens (`#6da33e` / `#436426`, distance 0.18).
 */
export const DEFAULT_RULE_TOLERANCE = 0.08;

/**
 * Which items of a layer a {@link LayerRule} claims.
 *
 * Every field that is set narrows the match further (they AND together). An
 * empty match claims every item on the layer.
 */
export interface RuleMatch {
  /**
   * Restrict by what the item paints: `'fill'` = the PDF fills it
   * (`kind` `'fill'` / `'fillstroke'`), `'stroke'` = the PDF strokes it
   * (`'stroke'` / `'fillstroke'`), `'any'` (default) = no constraint.
   */
  kind?: 'fill' | 'stroke' | 'any';
  /** `#rrggbb` list; matches when the item's own fill colour is near one of them. */
  fillColor?: string[];
  /** `#rrggbb` list; matches when the item's own stroke colour is near one of them. */
  strokeColor?: string[];
  /**
   * How far a colour may be from a listed one and still match: 0..1, where 1 is
   * the diagonal of the RGB cube. Default {@link DEFAULT_RULE_TOLERANCE}.
   */
  tolerance?: number;
  /**
   * Size window in page pt. The measured radius is `circle.r` for circle-like
   * items and half the longest bbox side otherwise.
   */
  minRadius?: number;
  maxRadius?: number;
}

/**
 * An ordered colour/size sub-rule inside a layer.
 *
 * Items matching a rule are painted in their **own pass**, with `style` deep-
 * merged over the layer style — which is what lets one CAD layer carry several
 * materials (the sample's `skica hatchi` holds pink hatch strokes, green area
 * fills and tree discs all at once). The first matching rule wins; items that
 * match nothing are painted by the base layer style.
 *
 * `style.rules` is ignored — rules do not nest.
 */
export interface LayerRule {
  /** Stable id, unique within the layer. Used as a cache key by the renderer. */
  id: string;
  /** Human label shown on the rule card. */
  name: string;
  match: RuleMatch;
  /** Deep-merged over the layer style for this rule's pass. */
  style: DeepPartial<LayerStyle>;
}

/**
 * Font family bucket the engine substitutes for the PDF's own face.
 *
 * We never re-rasterise PDF glyphs (core keeps no font programs), so a label is
 * always redrawn with a system face; this picks which one.
 */
export type TextFontFamily = 'sans' | 'serif' | 'mono';

/** White-ish outline drawn behind a label so it survives a busy texture. */
export interface TextHaloStyle {
  enabled: boolean;
  /** `#rrggbb`. */
  color: string;
  /** Outline width in page pt (the stroke straddles the glyph edge). */
  width: number;
  /** 0..1. */
  opacity: number;
}

/** How a layer's `text` items are redrawn. */
export interface TextStyle {
  /** Master switch — `false` hides every label on the layer. */
  visible: boolean;
  /** `'source'` keeps the PDF's own text colour; `'color'` overrides with `color`. */
  mode: 'source' | 'color';
  color: string;
  /** 0..1, multiplied into the resolved colour. */
  opacity: number;
  fontFamily: TextFontFamily;
  /** Multiplier on the PDF's font size. 1 = as authored. */
  sizeScale: number;
  /**
   * Draw every label axis-aligned, dropping the rotation the PDF authored but
   * keeping the run's position and size.
   *
   * CAD sets contour elevations and path names along the feature they annotate,
   * which is right on a survey drawing and wrong on a presentation plan — a
   * reader tilts their head at "312" written up a slope. The rotation is still
   * the stored truth in `PlanTextInfo.matrix`; this only changes how it paints.
   */
  upright: boolean;
  halo: TextHaloStyle;
}

export interface LayerStyle {
  /** Master switch for the layer. */
  visible: boolean;
  /** 0..1 applied to the whole composited layer. */
  opacity: number;
  fill: FillStyle;
  stroke: StrokeStyle;
  effects: EffectStyle;
  symbols: SymbolStyle;
  /**
   * Additive: which stroke-only paths the styled fill may fill.
   * Unset reads as `'source'` (see {@link FillOverride}).
   */
  fillOverride?: FillOverride;
  /**
   * Additive: ordered colour/size sub-rules, each painted in its own pass.
   * See {@link LayerRule}. Unset / empty = the layer paints in one pass.
   */
  rules?: LayerRule[];
  /** Label treatment for the layer's `kind === 'text'` items. */
  text: TextStyle;
}

/* ------------------------------------------------------------------ */
/* Project (preset) model                                              */
/* ------------------------------------------------------------------ */

export interface BackgroundStyle {
  mode: 'color' | 'texture';
  color: string;
  textureId: TextureId;
  scale: number;
  rotation: number;
  opacity: number;
  /** 0..1 dark vignette at the page edges. */
  vignette: number;
  /** 0..1 monochrome grain over the whole render. */
  grain: number;
  seed: number;
}

/**
 * Which passes a {@link ClipStyle} masks.
 *
 * * `'fills'` (the default) — only passes that lay down an area: a styled fill
 *   (`fill.mode !== 'none'`), a source fill the style left alone, or a symbol
 *   scatter. This is the "ground textures, forest scatter, hatches" set, and it
 *   is why pure linework layers stay whole unless the user says otherwise.
 * * `'all'` — every pass, linework included.
 * * a list — explicit targets, matched against a layer id, a layer *name*
 *   (case-insensitive), or `name#ruleId` / `id#ruleId` for a single sub-rule.
 */
export type ClipTargets = 'all' | 'fills' | string[];

/**
 * Clip the render to a site boundary.
 *
 * The chosen layer's closed paths are rasterised once per output geometry into a
 * mask, and that mask is applied to the composite of every pass
 * {@link affectsLayers} selects — so a ground texture, a forest scatter or a
 * hatch stops dead at the property line instead of bleeding across the sheet.
 *
 * The boundary is read with {@link FillOverride} semantics, because a CAD site
 * boundary is routinely a single *stroke-only* closed polyline (the sample's
 * `območje` is exactly one such path). {@link fillOverride} names which reading
 * to use; the engine widens it automatically if the strict one yields no area.
 */
export interface ClipStyle {
  enabled: boolean;
  /** OCG id of the boundary layer. Preferred when it resolves against the doc. */
  layerId?: string;
  /** CAD layer name — how a preset names the boundary, and the import fallback. */
  layerName?: string;
  /** Restrict the boundary to one sub-rule's items. */
  ruleId?: string;
  /** `'inside'` keeps what the boundary encloses; `'outside'` keeps the rest. */
  mode: 'inside' | 'outside';
  /** Soft edge on the mask, page pt. 0 = a hard cut. */
  feather: number;
  /** Which passes the mask applies to. See {@link ClipTargets}. */
  affectsLayers: ClipTargets;
  /** How the boundary's own paths are closed. Unset reads as `'closed'`. */
  fillOverride?: FillOverride;
  /**
   * A soft drop shadow cast by the *mask* — the site plate floating over the
   * paper. It is painted once, under every layer, which is what a per-layer
   * `dropShadow` on the boundary cannot do (that one is clipped away by its own
   * mask, and it never covered the layers stacked above it anyway).
   */
  shadow: ShadowStyle;
}

export interface Project {
  /** Schema version for preset import/export. */
  version: 1;
  name: string;
  /** layerId -> style. Layers absent here fall back to `defaultLayerStyle()`. */
  styles: Record<string, LayerStyle>;
  background: BackgroundStyle;
  /** Paint order, back to front. Layer ids not listed are painted last, in doc order. */
  order: string[];
  /** Global post effects applied to the composited page. */
  post: PostStyle;
  /**
   * `layerId -> layer name` recorded when the project was created or exported.
   *
   * `styles` and `order` are keyed by pdf.js OCG ids, which are only stable
   * within one loaded document, so this map is what lets an imported preset be
   * re-keyed onto another PDF (`retargetProject`). Optional: an older preset
   * file simply has no names to match on.
   */
  layerNames?: Record<string, string>;
  /**
   * Additive: clip the render to a site boundary. Unset / `enabled: false`
   * renders the whole sheet. See {@link ClipStyle}.
   */
  clip?: ClipStyle;
  /**
   * Optional inline copies of the imported art this project references.
   *
   * A project normally names custom textures / sprite sets by hash only, so the
   * JSON stays small and two projects share one copy in IndexedDB. "Export with
   * images" additionally embeds the source bitmaps as data URLs, which makes
   * the file self-contained — importing it on another machine restores them
   * into IndexedDB under the same hashes (see
   * `src/assets/imported.ts#restoreProjectAssets`).
   */
  assets?: ProjectAssets;
  /**
   * Additive: the presentation furniture drawn on top of the plan — north
   * arrow, scale bar, legend. Unset reads as {@link defaultAnnotations} for the
   * page (an older preset simply has none), so every consumer must go through
   * `resolveAnnotations(project, pageSize)` rather than reading this directly.
   */
  annotations?: AnnotationSettings;
  /**
   * Additive: the drawing's plan scale. Auto-detected from a `M 1 : 500` label
   * in the extracted text when the project is created; without it the scale bar
   * has no idea how many metres a page point is worth.
   */
  scale?: PlanScale;
  /**
   * Additive: `#rrggbb` values the user picked recently, most recent first.
   * Offered next to the document's own palette on every colour control.
   */
  recentColors?: string[];
}

/** One imported texture, inlined into a project file. */
export interface EmbeddedTexture {
  hash: string;
  name: string;
  seamless: SeamlessMode;
  /** `data:image/...;base64,…` of the **original** upload, not the tile. */
  image: string;
}

/** One imported sprite set, inlined into a project file. */
export interface EmbeddedSpriteSet {
  hash: string;
  name: string;
  sprites: {
    /** `data:image/png;base64,…` of the trimmed, centred sprite. */
    image: string;
    /** Canopy radius as a fraction of the sprite's half-size, 0..1. */
    radiusFrac: number;
  }[];
  /** Whether the set draws a synthesised drop shadow under each sprite. */
  autoShadow: boolean;
}

export interface ProjectAssets {
  textures: EmbeddedTexture[];
  spriteSets: EmbeddedSpriteSet[];
}


/* ------------------------------------------------------------------ */
/* Annotations (drawn by src/engine/annotations.ts)                    */
/* ------------------------------------------------------------------ */

/**
 * Plan scale, as the drawing's own ratio denominator.
 *
 * A page point is 25.4/72 mm of paper, so at 1:`denominator` one page point is
 * `denominator × 25.4/72 ÷ 1000` metres on the ground — the only number that
 * makes a scale bar mean anything. See `metresPerPoint()`.
 */
export interface PlanScale {
  /** `500` for M 1:500. */
  denominator: number;
  /** True when it was read out of the drawing rather than typed by the user. */
  detected?: boolean;
}

/** North-arrow shapes. All are drawn from vector primitives, at any dpi. */
export type NorthArrowStyle = 'needle' | 'compass' | 'triangle' | 'arrow' | 'star';

export interface NorthArrowSettings {
  enabled: boolean;
  style: NorthArrowStyle;
  /** Centre of the symbol, page pt. */
  x: number;
  y: number;
  /** Overall height, page pt. */
  size: number;
  /** Degrees clockwise. 0 points up the page. */
  rotation: number;
  /** The "north" ink. */
  color: string;
  /** The south half / dial face. */
  accent: string;
  opacity: number;
  /** Letter at the tip. Empty hides it. */
  label: string;
}

export interface ScaleBarSettings {
  enabled: boolean;
  /** Left end of the bar, page pt. */
  x: number;
  /** Top of the bar, page pt. */
  y: number;
  /**
   * Target bar length in page pt. The drawn bar snaps *down* to the nearest
   * round ground distance (1/2/5 × 10ⁿ metres), so the labels stay readable.
   */
  length: number;
  /** Bar thickness, page pt. */
  height: number;
  /** Alternating black/white blocks. */
  segments: number;
  color: string;
  altColor: string;
  /** Label height, page pt. */
  fontSize: number;
  opacity: number;
  /** Print `M 1:500` above the bar. */
  showRatio: boolean;
}

/** The card painted behind a legend so it survives the ground texture. */
export interface LegendCardStyle {
  enabled: boolean;
  color: string;
  opacity: number;
  /** Page pt of padding between the card edge and the content. */
  padding: number;
  radius: number;
  borderColor: string;
  borderWidth: number;
}

export interface LegendSettings {
  enabled: boolean;
  /** Top-left of the card, page pt. */
  x: number;
  y: number;
  columns: number;
  /** Width of one column, page pt. */
  columnWidth: number;
  /** Height of one row, page pt. */
  rowHeight: number;
  swatchWidth: number;
  swatchHeight: number;
  fontSize: number;
  color: string;
  opacity: number;
  /** Heading; empty hides it. */
  title: string;
  card: LegendCardStyle;
  /**
   * Entry key → replacement label. The key is a layer id for a layer's base
   * pass and `layerId|#ruleId` for one of its colour sub-rules — the same key
   * the renderer uses for a pass.
   */
  labels: Record<string, string>;
  /** Entry keys the user switched off. */
  hidden: string[];
}

/** How a {@link TextLabel}'s leader line ends at the thing it points at. */
export type LeaderStyle = 'line' | 'arrow' | 'dot';

/**
 * A free text label the user placed on the sheet.
 *
 * Deliberately part of {@link AnnotationSettings} rather than a list of its own:
 * annotations are the one thing every back-end already draws from a shared
 * vector IR (`src/engine/annotations.ts`), so a label reaches the PNG, the
 * layered PDF and the DXF for free. Positions are page pt, like everything else
 * in this file.
 */
export interface TextLabel {
  /** Stable id — the UI selection key. Unique within the project. */
  id: string;
  /** One line; newlines are collapsed to spaces by `labelText()`. */
  text: string;
  /** Anchor, page pt. `align` says which end of the run this is. */
  x: number;
  y: number;
  /** Em size, page pt. */
  fontSize: number;
  color: string;
  bold: boolean;
  align: 'left' | 'center' | 'right';
  /**
   * Paper-coloured outline drawn behind the glyphs, page pt. `0` = off. This is
   * what lets a label survive a ground texture or a tree canopy.
   */
  halo: number;
  /** Where the leader points, page pt, or `null` for a bare label. */
  leader: { x: number; y: number } | null;
  leaderStyle: LeaderStyle;
  /** 0..1. */
  opacity: number;
}

export interface AnnotationSettings {
  north: NorthArrowSettings;
  scaleBar: ScaleBarSettings;
  legend: LegendSettings;
  /**
   * Free text labels, in paint order (back to front). Additive: an older preset
   * has none, so every consumer goes through
   * `resolveAnnotations(project, pageSize)` rather than reading this directly.
   */
  labels: TextLabel[];
}

/**
 * One legend row: a paint pass of the project, and the label it goes out under.
 * Produced by `legendEntries()` in src/core/project.ts.
 */
export interface LegendEntry {
  /** `layerId`, or `layerId|#ruleId` — the renderer's own pass key. */
  key: string;
  layerId: string;
  ruleId: string | null;
  /** The layer's or rule's own name. */
  name: string;
  /** `name`, or the user's override from {@link LegendSettings.labels}. */
  label: string;
  /** The style that pass paints with. */
  style: LayerStyle;
}

export interface PostStyle {
  /** -1..1 */
  exposure: number;
  /** -1..1 */
  contrast: number;
  /** -1..1 */
  saturation: number;
  /** 0..1 blend towards a warm/cool grade. */
  temperature: number;
}

/* ------------------------------------------------------------------ */
/* Renderer contract (src/engine/*)                                    */
/* ------------------------------------------------------------------ */

/** The visible window into the page, in page pt. */
export interface Viewport {
  /** Page-pt coordinate at the top-left of the output. */
  x: number;
  y: number;
  /** Size of the visible region in page pt. */
  width: number;
  height: number;
}

export interface RenderOptions {
  /** Output resolution. 72 dpi == 1 px per page pt. */
  dpi: number;
  /** Region of the page to draw. Defaults to the whole page. */
  viewport?: Viewport;
  /**
   * Draw into this canvas instead of allocating one. Sized by the renderer.
   */
  target?: HTMLCanvasElement | OffscreenCanvas;
  /** Cap on a single canvas dimension; larger outputs are tiled. Default 8192. */
  maxTile?: number;
  /** Skip expensive effects for interactive panning. */
  preview?: boolean;
  /** Abort a long export. */
  signal?: AbortSignal;
  /** 0..1 progress reports during tiled export. */
  onProgress?: (fraction: number) => void;
}

export interface RenderResult {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  width: number;
  height: number;
  /** Page pt per output px. */
  scale: number;
  /** Milliseconds spent. */
  ms: number;
}

/**
 * The renderer contract. Implemented by src/engine/renderer.ts.
 *
 *   const r = await createRenderer(doc);
 *   const { canvas } = await r.render(project, { dpi: 96 });
 */
export interface Renderer {
  readonly doc: PlanDocument;
  render(project: Project, options: RenderOptions): Promise<RenderResult>;
  /** Render straight into an existing 2D/WebGL canvas (interactive preview). */
  renderTo(
    target: HTMLCanvasElement | OffscreenCanvas,
    project: Project,
    options: RenderOptions,
  ): Promise<RenderResult>;
  /** Free GPU/texture resources. */
  dispose(): void;
}

/** Signature of `src/engine/renderer.ts#createRenderer`. */
export type CreateRenderer = (
  doc: PlanDocument,
  opts?: { preferWebGL?: boolean },
) => Promise<Renderer>;

/**
 * Convenience free-function form required by the brief:
 * `render(doc, project, { dpi, viewport })`.
 * Implemented in src/engine/renderer.ts on top of `createRenderer`.
 */
export type RenderFn = (
  doc: PlanDocument,
  project: Project,
  options: RenderOptions,
) => Promise<RenderResult>;

/** PNG export helper (src/engine/export.ts). Tiles internally above `maxTile`. */
export type ExportPng = (
  doc: PlanDocument,
  project: Project,
  options: RenderOptions & { filename?: string },
) => Promise<Blob>;

/* ------------------------------------------------------------------ */
/* Assets contract (src/assets/*)                                      */
/* ------------------------------------------------------------------ */

export interface TextureRequest {
  kind: TextureId;
  /** Deterministic seed. */
  seed: number;
  /** Tile edge length in px. Must be a power of two for GL tiling. */
  size: number;
  /** Optional base colour override, `#rrggbb`. */
  color?: string;
}

/**
 * Procedural, seamless, self-contained (no network) texture generator.
 * `src/assets/textures.ts#generateTexture`.
 */
export type GenerateTexture = (req: TextureRequest) => Promise<ImageBitmap>;

export interface SpriteRequest {
  set: SpriteSetId;
  /** Deterministic seed. */
  seed: number;
  /** Sprite edge length in px. */
  size: number;
  /** How many variants to produce. */
  count: number;
}

export interface TreeSprite {
  /** Canopy art, premultiplied-friendly RGBA with soft edges. */
  canopy: ImageBitmap;
  /** Separate soft shadow blob, drawn offset under the canopy. */
  shadow: ImageBitmap;
  /** Canopy radius in sprite px (art is drawn centred). */
  radius: number;
}

/** `src/assets/sprites.ts#generateTreeSprites`. */
export type GenerateTreeSprites = (req: SpriteRequest) => Promise<TreeSprite[]>;

/**
 * The pair of generators the engine needs, bundled so it can be injected.
 *
 * `src/engine` must not import `src/assets` directly (module boundary), so it
 * ships fallback art and exposes `setAssetProvider(provider)`. The integrator
 * hands it the real implementation once:
 *
 * ```ts
 * setAssetProvider({ generateTexture, generateTreeSprites });
 * ```
 */
export interface AssetProvider {
  generateTexture: GenerateTexture;
  generateTreeSprites: GenerateTreeSprites;
}

/* ------------------------------------------------------------------ */
/* UI contract (src/ui/*)                                              */
/* ------------------------------------------------------------------ */

export interface PanelCallbacks {
  onProjectChange(project: Project): void;
  onExport(dpi: number): void;
  onPresetImport(project: Project): void;
}

export interface Panel {
  mount(root: HTMLElement): void;
  setDocument(doc: PlanDocument): void;
  setProject(project: Project): void;
  destroy(): void;
}

/** `src/ui/panel.ts#createPanel`. */
export type CreatePanel = (cb: PanelCallbacks) => Panel;
