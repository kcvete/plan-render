/**
 * Project (preset) defaults and (de)serialisation.
 *
 * Owned by core so that the engine, the UI and the preset files all agree on
 * one shape. Every field of {@link LayerStyle} has a default here, which is what
 * lets presets be sparse: a preset only names what it changes.
 */

import {
  CLOSE_TOLERANCE_PT,
  DEFAULT_RULE_TOLERANCE,
  type AnnotationSettings,
  type BackgroundStyle,
  type DeepPartial,
  type LegendCardStyle,
  type LegendSettings,
  type NorthArrowSettings,
  type NorthArrowStyle,
  type PageSize,
  type PlanScale,
  type ScaleBarSettings,
  type EffectStyle,
  type FillOverride,
  type FillStyle,
  type LayerRule,
  type LayerStyle,
  type LegendEntry,
  type PlanDocument,
  type PlanItem,
  type PostStyle,
  type Project,
  type RuleMatch,
  type ShadowStyle,
  type StrokeStyle,
  type SymbolStyle,
  type TextHaloStyle,
  type TextStyle,
} from '../types';

export type { DeepPartial };

export function defaultShadow(): ShadowStyle {
  return { enabled: false, blur: 6, offsetX: 3, offsetY: 4, color: '#000000', opacity: 0.35 };
}

export function defaultFill(): FillStyle {
  return {
    mode: 'none',
    color: '#808080',
    textureId: 'grass',
    scale: 1,
    rotation: 0,
    opacity: 1,
    blend: 'normal',
    tint: 0,
  };
}

export function defaultStroke(): StrokeStyle {
  return {
    enabled: true,
    color: '#000000',
    width: 0,
    dash: [],
    opacity: 1,
    blend: 'normal',
    useSourceWidth: true,
  };
}

export function defaultEffects(): EffectStyle {
  return {
    feather: 0,
    innerShadow: defaultShadow(),
    dropShadow: defaultShadow(),
    grain: 0,
    grainScale: 1,
  };
}

export function defaultSymbols(): SymbolStyle {
  return {
    mode: 'none',
    spriteSet: 'mixed',
    scale: 1,
    scaleJitter: 0.25,
    rotationJitter: 1,
    positionJitter: 0.1,
    shadow: { ...defaultShadow(), enabled: true },
    seed: 1,
    minRadius: 1,
    maxRadius: 200,
    colorFilter: null,
    minCircularity: 0.9,
    density: 1.5,
    minArea: 250,
    floorOpacity: 0.35,
  };
}

export function defaultTextHalo(): TextHaloStyle {
  return { enabled: false, color: '#ffffff', width: 0.4, opacity: 0.9 };
}

/**
 * Labels default to "reproduce the PDF": visible, in the source colour, at the
 * authored size. A preset opts into an override colour or a halo.
 */
export function defaultText(): TextStyle {
  return {
    visible: true,
    mode: 'source',
    color: '#3c3c3c',
    opacity: 1,
    fontFamily: 'sans',
    sizeScale: 1,
    upright: false,
    halo: defaultTextHalo(),
  };
}

export function defaultLayerStyle(): LayerStyle {
  return {
    visible: true,
    opacity: 1,
    fill: defaultFill(),
    stroke: defaultStroke(),
    effects: defaultEffects(),
    symbols: defaultSymbols(),
    fillOverride: 'source',
    rules: [],
    text: defaultText(),
  };
}

export function defaultBackground(): BackgroundStyle {
  return {
    mode: 'color',
    color: '#ffffff',
    textureId: 'paper',
    scale: 1,
    rotation: 0,
    opacity: 1,
    vignette: 0,
    grain: 0,
    seed: 7,
  };
}

export function defaultPost(): PostStyle {
  return { exposure: 0, contrast: 0, saturation: 0, temperature: 0 };
}

/* ------------------------------------------------------------------ */
/* Annotations                                                         */
/* ------------------------------------------------------------------ */

/** The page a set of annotation defaults is laid out for. */
export const DEFAULT_ANNOTATION_PAGE: PageSize = { width: 3370, height: 2384, rotation: 0 };

/**
 * Plan scale used when the drawing does not say. 1:500 is the site-plan default
 * this tool was built against; {@link PlanScale.detected} records that it is a
 * guess, and the Page tab says so.
 */
export const DEFAULT_SCALE_DENOMINATOR = 500;

/** `M 1 : 500`, `M1:200`, `M 1:1000` — the label CAD writes the scale as. */
const SCALE_LABEL = /\bM\s*1\s*:\s*(\d{1,6})\b/i;

/**
 * The drawing's plan scale, read out of its own text.
 *
 * The sample carries one 40 pt `"M 1 : 500"` run in the bottom-left corner, and
 * that string is the only place the file records the thing a scale bar cannot
 * be drawn without. Largest label wins when a drawing carries several — the
 * title-block one is set bigger than any note.
 */
export function detectPlanScale(doc: PlanDocument): PlanScale | null {
  let best: { denominator: number; size: number } | null = null;
  for (const item of doc.items) {
    if (item.kind !== 'text' || !item.text) continue;
    const match = SCALE_LABEL.exec(item.text.str);
    if (!match) continue;
    const denominator = Number(match[1]);
    if (!Number.isFinite(denominator) || denominator <= 0) continue;
    if (!best || item.text.fontSize > best.size) {
      best = { denominator, size: item.text.fontSize };
    }
  }
  return best ? { denominator: best.denominator, detected: true } : null;
}

/** The project's scale, with the documented fallback. */
export function planScale(project: Project): PlanScale {
  const raw = project.scale;
  if (!raw || !Number.isFinite(raw.denominator) || raw.denominator <= 0) {
    return { denominator: DEFAULT_SCALE_DENOMINATOR, detected: false };
  }
  return raw;
}

/**
 * Ground metres one page point covers.
 *
 * `1 pt = 25.4/72 mm` of paper; at 1:`denominator` that is
 * `denominator × 25.4/72` mm on the ground. At 1:500 a point is 0.176 m, so the
 * sample's 3370 pt page is 594 m wide.
 */
export function metresPerPoint(scale: PlanScale | number): number {
  const denominator = typeof scale === 'number' ? scale : scale.denominator;
  return (Math.max(1e-6, denominator) * 25.4) / 72 / 1000;
}

export function defaultNorthArrow(page: PageSize = DEFAULT_ANNOTATION_PAGE): NorthArrowSettings {
  const size = Math.max(24, Math.min(page.width, page.height) * 0.075);
  return {
    enabled: false,
    style: 'needle',
    // Bottom-centre-right: on the sample sheet that is clear paper below the
    // site, where the legend and scale bar down the left margin cannot reach.
    x: page.width * 0.74,
    y: page.height * 0.925,
    size,
    rotation: 0,
    color: '#2f3630',
    accent: '#ffffff',
    opacity: 1,
    label: 'N',
  };
}

export function defaultScaleBar(page: PageSize = DEFAULT_ANNOTATION_PAGE): ScaleBarSettings {
  return {
    enabled: false,
    x: page.width * 0.033,
    y: page.height * 0.889,
    length: Math.max(60, page.width * 0.15),
    height: Math.max(4, page.height * 0.0075),
    segments: 4,
    color: '#2f3630',
    altColor: '#ffffff',
    fontSize: Math.max(6, page.height * 0.0105),
    opacity: 1,
    showRatio: true,
  };
}

export function defaultLegendCard(): LegendCardStyle {
  return {
    enabled: true,
    color: '#ffffff',
    opacity: 0.82,
    padding: 14,
    radius: 8,
    borderColor: '#b9bfb2',
    borderWidth: 0.8,
  };
}

export function defaultLegend(page: PageSize = DEFAULT_ANNOTATION_PAGE): LegendSettings {
  return {
    enabled: false,
    x: page.width * 0.033,
    y: page.height * 0.713,
    columns: 2,
    columnWidth: Math.max(90, page.width * 0.077),
    rowHeight: Math.max(10, page.height * 0.0113),
    swatchWidth: Math.max(12, page.width * 0.0104),
    swatchHeight: Math.max(8, page.height * 0.0084),
    fontSize: Math.max(6, page.height * 0.0055),
    color: '#2f3630',
    opacity: 1,
    title: 'Legend',
    card: defaultLegendCard(),
    labels: {},
    hidden: [],
  };
}

export function defaultAnnotations(page: PageSize = DEFAULT_ANNOTATION_PAGE): AnnotationSettings {
  return {
    north: defaultNorthArrow(page),
    scaleBar: defaultScaleBar(page),
    legend: defaultLegend(page),
  };
}

/**
 * The project's annotation settings, with every missing field defaulted for
 * `page`.
 *
 * `Project.annotations` is additive, so a preset written before annotations
 * existed — or one that only names `north.enabled` — still has to produce a
 * complete, page-sized set. Every consumer (renderer, PDF, DXF, inspector) goes
 * through here so they cannot disagree about a default.
 */
export function resolveAnnotations(
  project: Project,
  page: PageSize = DEFAULT_ANNOTATION_PAGE,
): AnnotationSettings {
  const base = defaultAnnotations(page);
  if (!project.annotations) return base;
  const merged = mergeStyle(base, project.annotations as DeepPartial<AnnotationSettings>);
  return {
    north: merged.north,
    scaleBar: merged.scaleBar,
    legend: {
      ...merged.legend,
      labels: { ...(merged.legend.labels ?? {}) },
      hidden: [...(merged.legend.hidden ?? [])],
    },
  };
}

/** Validate + copy an `annotations` block coming from a preset or a JSON file. */
export function normalizeAnnotations(
  raw: unknown,
  page: PageSize = DEFAULT_ANNOTATION_PAGE,
): AnnotationSettings {
  const base = defaultAnnotations(page);
  if (!isPlainObject(raw)) return base;
  const merged = mergeStyle(base, raw as DeepPartial<AnnotationSettings>);
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(merged.legend.labels ?? {})) {
    if (typeof v === 'string') labels[k] = v;
  }
  const hidden = Array.isArray(merged.legend.hidden)
    ? merged.legend.hidden.filter((v): v is string => typeof v === 'string')
    : [];
  return {
    north: { ...merged.north, style: normalizeNorthStyle(merged.north.style) },
    scaleBar: { ...merged.scaleBar, segments: clampInt(merged.scaleBar.segments, 1, 20, 4) },
    legend: { ...merged.legend, columns: clampInt(merged.legend.columns, 1, 6, 1), labels, hidden },
  };
}

const NORTH_STYLES: readonly NorthArrowStyle[] = [
  'needle',
  'compass',
  'triangle',
  'arrow',
  'star',
];

function normalizeNorthStyle(raw: unknown): NorthArrowStyle {
  return NORTH_STYLES.includes(raw as NorthArrowStyle) ? (raw as NorthArrowStyle) : 'needle';
}

function clampInt(value: unknown, lo: number, hi: number, fallback: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

/** Most recent first, de-duplicated, capped. */
export const MAX_RECENT_COLORS = 12;

export function pushRecentColor(list: readonly string[] | undefined, color: string): string[] {
  const hex = color.trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(hex)) return [...(list ?? [])];
  const out = [hex, ...(list ?? []).filter((c) => c.toLowerCase() !== hex)];
  return out.slice(0, MAX_RECENT_COLORS);
}

/** A project that reproduces the PDF as-is: source colours, no effects. */
export function createProject(doc: PlanDocument, name = 'Untitled'): Project {
  const styles: Record<string, LayerStyle> = {};
  for (const layer of doc.layers) {
    const style = defaultLayerStyle();
    style.visible = layer.visible;
    styles[layer.id] = style;
  }
  return {
    version: 1,
    name,
    styles,
    background: defaultBackground(),
    order: doc.layers.map((l) => l.id),
    post: defaultPost(),
    layerNames: layerNameMap(doc),
    annotations: defaultAnnotations(doc.pageSize),
    scale: detectPlanScale(doc) ?? {
      denominator: DEFAULT_SCALE_DENOMINATOR,
      detected: false,
    },
    recentColors: [],
  };
}

/** `layerId -> layer name`, the key an exported preset is re-matched by. */
export function layerNameMap(doc: PlanDocument): Record<string, string> {
  const names: Record<string, string> = {};
  for (const layer of doc.layers) names[layer.id] = layer.name;
  return names;
}

/* ------------------------------------------------------------------ */
/* Sparse presets                                                      */
/* ------------------------------------------------------------------ */

/**
 * A preset does not name layers by id (ids differ per PDF) — it names them by
 * the CAD layer *name*, plus an optional `'*'` entry applied to every layer
 * first. Names are matched case-insensitively after trimming.
 */
export interface Preset {
  name: string;
  background?: DeepPartial<BackgroundStyle>;
  post?: DeepPartial<PostStyle>;
  /** layer name (or `'*'`) -> partial style. */
  layers: Record<string, DeepPartial<LayerStyle>>;
  /** Explicit paint order by layer name, back to front. Unlisted layers keep doc order. */
  order?: string[];
  /**
   * North arrow / scale bar / legend, merged over the page-sized defaults.
   * A preset only names what it turns on — positions default to the page.
   */
  annotations?: DeepPartial<AnnotationSettings>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Deep-merge `patch` into `base`, replacing arrays wholesale.
 *
 * `undefined` means "leave this alone". `null` is a *value*: it is the
 * documented "no filter" state of `SymbolStyle.colorFilter`, and the inspector
 * emits it when the "Only colours" field is emptied, so it has to overwrite —
 * otherwise the filter can never be cleared. The single exception is a `null`
 * over a nested style object (`fill`, `stroke`, …), which can only be malformed
 * input and would crash the renderer; that one is ignored.
 */
export function mergeStyle<T>(base: T, patch: DeepPartial<T> | undefined): T {
  if (patch === undefined) return base;
  if (patch === null) return isPlainObject(base) ? base : (null as unknown as T);
  if (Array.isArray(patch)) return patch.slice() as unknown as T;
  if (typeof patch !== 'object' || typeof base !== 'object' || base === null) {
    return patch as unknown as T;
  }
  const out = { ...(base as object) } as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    const prev = (base as Record<string, unknown>)[k];
    out[k] = mergeStyle(prev, v as never);
  }
  return out as T;
}

const key = (s: string): string => s.trim().toLowerCase();

/** `defaultStroke().color` — the sentinel for "no explicit stroke colour". */
export const DEFAULT_STROKE_COLOR = '#000000';

/**
 * Where a layer's stroke colour comes from.
 *
 * `stroke.mode` wins when set. When it is unset the value is inferred from the
 * colour: still at `defaultStroke().color` means "keep the PDF's own stroke
 * colours", anything else means "override". That inference is why the UI always
 * writes `mode` explicitly — otherwise picking pure black in the colour picker
 * would read as "use the PDF's colours" instead.
 */
export function resolveStrokeMode(stroke: StrokeStyle): 'source' | 'color' {
  if (stroke.mode) return stroke.mode;
  return stroke.color.toLowerCase() === DEFAULT_STROKE_COLOR ? 'source' : 'color';
}

/* ------------------------------------------------------------------ */
/* Colour sub-rules                                                    */
/* ------------------------------------------------------------------ */

/** `style.fillOverride`, with the documented default. */
export function resolveFillOverride(style: LayerStyle): FillOverride {
  return style.fillOverride ?? 'source';
}

/** A layer's sub-rules, always as an array (never `undefined`). */
export function layerRules(style: LayerStyle): readonly LayerRule[] {
  return style.rules ?? EMPTY_RULES;
}

const EMPTY_RULES: readonly LayerRule[] = [];

/** `#rrggbb` (or `#rgb`) -> `[r, g, b]` in 0..1, or `null` when unparseable. */
function rgb01(hex: string): [number, number, number] | null {
  const v = hex.trim();
  const short = /^#?([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(v);
  const long = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(v);
  if (short) {
    return [
      parseInt(short[1] + short[1], 16) / 255,
      parseInt(short[2] + short[2], 16) / 255,
      parseInt(short[3] + short[3], 16) / 255,
    ];
  }
  if (!long) return null;
  return [
    parseInt(long[1], 16) / 255,
    parseInt(long[2], 16) / 255,
    parseInt(long[3], 16) / 255,
  ];
}

const RGB_DIAGONAL = Math.sqrt(3);

/**
 * Distance between two `#rrggbb` colours, 0..1.
 *
 * Plain Euclidean distance in the unit RGB cube, normalised by the cube's
 * diagonal so the scale is the same whichever pair you compare. Good enough for
 * "is this the same CAD pen?", which is all {@link RuleMatch} asks. Returns 1
 * (never matches) when either colour is missing or malformed.
 */
export function colorDistance(a: string | null | undefined, b: string | null | undefined): number {
  if (!a || !b) return 1;
  const x = rgb01(a);
  const y = rgb01(b);
  if (!x || !y) return 1;
  const dr = x[0] - y[0];
  const dg = x[1] - y[1];
  const db = x[2] - y[2];
  return Math.sqrt(dr * dr + dg * dg + db * db) / RGB_DIAGONAL;
}

function nearAny(color: string | null, list: readonly string[], tolerance: number): boolean {
  if (!color) return false;
  for (const candidate of list) {
    if (colorDistance(color, candidate) <= tolerance) return true;
  }
  return false;
}

/**
 * The size a {@link RuleMatch} radius window is compared against: the detected
 * circle radius for circle-like items, half the longest bbox side otherwise (so
 * a size window is still meaningful for hatch segments and polygons).
 */
export function itemRadius(item: PlanItem): number {
  if (item.circle) return item.circle.r;
  return Math.max(item.bbox.w, item.bbox.h) / 2;
}

/** Does `item` satisfy every constraint `match` sets? */
export function matchesRule(item: PlanItem, match: RuleMatch): boolean {
  const kind = match.kind ?? 'any';
  if (kind === 'fill' && item.kind !== 'fill' && item.kind !== 'fillstroke') return false;
  if (kind === 'stroke' && item.kind !== 'stroke' && item.kind !== 'fillstroke') return false;

  const tolerance = match.tolerance ?? DEFAULT_RULE_TOLERANCE;
  if (match.fillColor && match.fillColor.length > 0) {
    if (!nearAny(item.fillColor, match.fillColor, tolerance)) return false;
  }
  if (match.strokeColor && match.strokeColor.length > 0) {
    if (!nearAny(item.strokeColor, match.strokeColor, tolerance)) return false;
  }
  if (match.minRadius !== undefined || match.maxRadius !== undefined) {
    const r = itemRadius(item);
    if (match.minRadius !== undefined && r < match.minRadius) return false;
    if (match.maxRadius !== undefined && r > match.maxRadius) return false;
  }
  return true;
}

/** The first rule that claims `item`, or `null` when the base style paints it. */
export function firstMatchingRule(
  item: PlanItem,
  rules: readonly LayerRule[],
): LayerRule | null {
  for (const rule of rules) {
    if (matchesRule(item, rule.match)) return rule;
  }
  return null;
}

/**
 * The concrete style one rule's pass paints with: the layer style with the
 * rule's patch merged over it.
 *
 * `rules` is dropped from the result — rules do not nest, and leaving the
 * parent's list in place would make the renderer split the pass again.
 */
export function ruleLayerStyle(base: LayerStyle, rule: LayerRule): LayerStyle {
  const merged = mergeStyle(base, rule.style);
  return { ...merged, rules: [] };
}

let ruleSeq = 0;

/** A fresh rule id. Unique per session; ids only have to be unique per layer. */
export function newRuleId(): string {
  ruleSeq += 1;
  return `r${Date.now().toString(36)}${ruleSeq.toString(36)}`;
}

/** A rule matching one `#rrggbb` on one channel — what "+ Rule from colour" makes. */
export function ruleFromColor(color: string, channel: 'fill' | 'stroke'): LayerRule {
  return {
    id: newRuleId(),
    name: `${channel === 'fill' ? 'Fill' : 'Stroke'} ${color}`,
    match:
      channel === 'fill'
        ? { kind: 'fill', fillColor: [color] }
        : { kind: 'stroke', strokeColor: [color] },
    style: {},
  };
}

/** Replace a rule's style patch, returning a new rule (rules are immutable). */
export function patchRuleStyle(rule: LayerRule, patch: DeepPartial<LayerStyle>): LayerRule {
  return {
    ...rule,
    style: mergeStyle(rule.style as LayerStyle, patch as DeepPartial<LayerStyle>),
  };
}

/**
 * Validate + deep-copy a rules array coming from a preset or a JSON file.
 *
 * Presets are module-level constants and imported JSON is untrusted, so this is
 * where both become plain owned data: ids are filled in when missing, matches
 * are reduced to the fields {@link RuleMatch} declares, and the style patch is
 * structurally cloned so editing one project can never write through into a
 * preset object.
 */
export function normalizeRules(raw: unknown): LayerRule[] {
  if (!Array.isArray(raw)) return [];
  const out: LayerRule[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    let id = typeof entry.id === 'string' && entry.id ? entry.id : newRuleId();
    while (seen.has(id)) id = newRuleId();
    seen.add(id);
    out.push({
      id,
      name: typeof entry.name === 'string' && entry.name ? entry.name : `Rule ${out.length + 1}`,
      match: normalizeMatch(entry.match),
      style: isPlainObject(entry.style)
        ? (clone(entry.style) as DeepPartial<LayerStyle>)
        : {},
    });
  }
  return out;
}

function normalizeMatch(raw: unknown): RuleMatch {
  if (!isPlainObject(raw)) return {};
  const match: RuleMatch = {};
  if (raw.kind === 'fill' || raw.kind === 'stroke' || raw.kind === 'any') match.kind = raw.kind;
  const fill = hexList(raw.fillColor);
  if (fill) match.fillColor = fill;
  const stroke = hexList(raw.strokeColor);
  if (stroke) match.strokeColor = stroke;
  if (typeof raw.tolerance === 'number' && Number.isFinite(raw.tolerance)) {
    match.tolerance = Math.max(0, Math.min(1, raw.tolerance));
  }
  if (typeof raw.minRadius === 'number' && Number.isFinite(raw.minRadius)) {
    match.minRadius = raw.minRadius;
  }
  if (typeof raw.maxRadius === 'number' && Number.isFinite(raw.maxRadius)) {
    match.maxRadius = raw.maxRadius;
  }
  return match;
}

function hexList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((v): v is string => typeof v === 'string' && rgb01(v) !== null);
  return out.length ? out : undefined;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Coerce an unknown `fillOverride` to a legal value. */
export function normalizeFillOverride(raw: unknown): FillOverride {
  return raw === 'closed' || raw === 'all' ? raw : 'source';
}

/* ------------------------------------------------------------------ */
/* Path closure — shared by the renderer and the inspector             */
/* ------------------------------------------------------------------ */

/**
 * Does this path enclose an area, allowing `tolerancePt` of endpoint gap?
 *
 * An explicit `Close` counts, and so does a subpath whose last point lands back
 * on its first — CAD polygons are routinely written out without `h`, sometimes
 * with a sliver of a gap (which is what {@link FillOverride} `'closed'` widens
 * the tolerance for).
 *
 * Lives here rather than in the engine because the inspector needs the *same*
 * answer to decide whether a layer has anything fillable at all; two
 * implementations would disagree and the "no fillable shapes" hint would lie.
 */
export function pathEnclosesArea(data: Float32Array, tolerancePt = 1e-3): boolean {
  let i = 0;
  let sx = 0;
  let sy = 0;
  let cx = 0;
  let cy = 0;
  let started = false;
  let points = 0;
  const n = data.length;
  while (i < n) {
    const cmd = data[i++];
    switch (cmd) {
      case 0: // MoveTo
        if (started && points > 2 && near(cx, cy, sx, sy, tolerancePt)) return true;
        sx = cx = data[i++];
        sy = cy = data[i++];
        started = true;
        points = 1;
        break;
      case 1: // LineTo
        cx = data[i++];
        cy = data[i++];
        points++;
        break;
      case 2: // CurveTo
        i += 4;
        cx = data[i++];
        cy = data[i++];
        points++;
        break;
      case 3: // QuadTo
        i += 2;
        cx = data[i++];
        cy = data[i++];
        points++;
        break;
      case 4: // Close
        return true;
      default:
        return false;
    }
  }
  return started && points > 2 && near(cx, cy, sx, sy, tolerancePt);
}

function near(ax: number, ay: number, bx: number, by: number, tolerance: number): boolean {
  return Math.abs(ax - bx) <= tolerance && Math.abs(ay - by) <= tolerance;
}

/**
 * Would this item receive a styled fill under `override`?
 *
 * The same decision {@link FillOverride} documents, used by the engine to paint
 * and by the inspector to tell the user whether the Fill section can do
 * anything on this layer.
 */
export function itemAcceptsFill(item: PlanItem, override: FillOverride): boolean {
  if (item.kind === 'fill' || item.kind === 'fillstroke') return true;
  if (item.kind !== 'stroke') return false;
  if (override === 'all') return true;
  if (item.path.length === 0) return false;
  return pathEnclosesArea(item.path, override === 'closed' ? CLOSE_TOLERANCE_PT : 1e-3);
}

/* ------------------------------------------------------------------ */
/* Legend entries                                                      */
/* ------------------------------------------------------------------ */

/** Does this pass put anything on the page worth a legend row? */
function passPaints(style: LayerStyle): boolean {
  if (!style.visible || style.opacity <= 0) return false;
  return style.fill.mode !== 'none' || style.stroke.enabled || style.symbols.mode !== 'none';
}

/**
 * `doc → "layerId|rulesKey" → item counts per pass`.
 *
 * Deciding whether a rule's pass is empty means matching every item on the
 * layer — 44k of them on `skica hatchi`. The answer depends only on the rule
 * *matches*, never on their styles, so it survives a slider drag; without this
 * memo the legend would re-scan the document on every edit.
 */
const passCountCache = new WeakMap<PlanDocument, Map<string, Map<string, number>>>();

function passCounts(doc: PlanDocument, layerId: string, style: LayerStyle): Map<string, number> {
  const rules = layerRules(style);
  const key = `${layerId}|${JSON.stringify(rules.map((r) => [r.id, r.match]))}`;
  let byKey = passCountCache.get(doc);
  if (!byKey) {
    byKey = new Map();
    passCountCache.set(doc, byKey);
  }
  const hit = byKey.get(key);
  if (hit) return hit;

  const counts = new Map<string, number>();
  counts.set('', 0);
  for (const rule of rules) counts.set(rule.id, 0);
  for (const item of doc.items) {
    if (item.layerId !== layerId) continue;
    let claimed: string | null = null;
    for (const rule of rules) {
      if (matchesRule(item, rule.match)) {
        claimed = rule.id;
        break;
      }
    }
    const k = claimed ?? '';
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  byKey.set(key, counts);
  return counts;
}

/**
 * One row per visible layer / colour rule that actually paints, in paint order
 * (back to front — ground first, buildings last, which is how a plan reads).
 */
export function legendEntries(doc: PlanDocument, project: Project): LegendEntry[] {
  const settings = resolveAnnotations(project, doc.pageSize).legend;
  const hidden = new Set(settings.hidden);
  const out: LegendEntry[] = [];
  for (const layerId of paintOrder(doc, project)) {
    const layer = doc.layerById.get(layerId);
    if (!layer || layer.itemCount === 0) continue;
    const style = styleFor(project, layerId);
    if (!style.visible || style.opacity <= 0) continue;
    const rules = layerRules(style);
    const counts = passCounts(doc, layerId, style);

    const push = (key: string, ruleId: string | null, name: string, s: LayerStyle): void => {
      if (hidden.has(key) || !passPaints(s)) return;
      out.push({ key, layerId, ruleId, name, label: settings.labels[key] ?? name, style: s });
    };

    if (rules.length === 0) {
      if ((counts.get('') ?? 0) > 0) push(layerId, null, layer.name, style);
      continue;
    }
    if ((counts.get('') ?? 0) > 0) push(layerId, null, layer.name, { ...style, rules: [] });
    for (const rule of rules) {
      if ((counts.get(rule.id) ?? 0) === 0) continue;
      push(`${layerId}|#${rule.id}`, rule.id, rule.name, ruleLayerStyle(style, rule));
    }
  }
  return out;
}


/** Turn a name-keyed {@link Preset} into a concrete id-keyed {@link Project}. */
export function applyPreset(doc: PlanDocument, preset: Preset): Project {
  const project = createProject(doc, preset.name);
  const byName = new Map<string, DeepPartial<LayerStyle>>();
  for (const [name, patch] of Object.entries(preset.layers)) byName.set(key(name), patch);
  const wildcard = byName.get('*');

  for (const layer of doc.layers) {
    let style = project.styles[layer.id];
    if (wildcard) style = mergeStyle(style, wildcard);
    const patch = byName.get(key(layer.name));
    if (patch) style = mergeStyle(style, patch);
    // A preset is a module-level constant: `mergeStyle` replaces arrays by
    // reference, so without this the project would share the preset's rule
    // objects and editing one would mutate the other.
    project.styles[layer.id] = { ...style, rules: normalizeRules(style.rules) };
  }

  project.background = mergeStyle(project.background, preset.background);
  project.post = mergeStyle(project.post, preset.post);
  // A preset is a module-level constant; `normalizeAnnotations` deep-copies the
  // legend's `labels` / `hidden` containers so editing one project cannot write
  // back into it.
  project.annotations = normalizeAnnotations(
    mergeStyle(defaultAnnotations(doc.pageSize), preset.annotations),
    doc.pageSize,
  );

  if (preset.order) {
    const idsByName = new Map<string, string[]>();
    for (const l of doc.layers) {
      const k = key(l.name);
      const arr = idsByName.get(k);
      if (arr) arr.push(l.id);
      else idsByName.set(k, [l.id]);
    }
    const ordered: string[] = [];
    const used = new Set<string>();
    for (const name of preset.order) {
      for (const id of idsByName.get(key(name)) ?? []) {
        if (!used.has(id)) {
          used.add(id);
          ordered.push(id);
        }
      }
    }
    for (const l of doc.layers) if (!used.has(l.id)) ordered.push(l.id);
    project.order = ordered;
  }

  return project;
}

/* ------------------------------------------------------------------ */
/* Import / export                                                     */
/* ------------------------------------------------------------------ */

export function serializeProject(project: Project, doc?: PlanDocument): string {
  // Styles are keyed by pdf.js OCG object id, which is per-document. Recording
  // the names alongside is what lets `retargetProject` re-key the file onto
  // another PDF (or the same drawing re-exported with different ids).
  const out: Project = doc ? { ...project, layerNames: layerNameMap(doc) } : project;
  return JSON.stringify(out, null, 2);
}

/**
 * Parse a project JSON string, filling in any field the file omits. Throws on
 * malformed input rather than silently producing a half-built project.
 */
export function parseProject(json: string): Project {
  const raw: unknown = JSON.parse(json);
  if (!raw || typeof raw !== 'object') throw new Error('preset: expected a JSON object');
  const p = raw as Partial<Project>;
  if (p.version !== 1) throw new Error(`preset: unsupported version ${String(p.version)}`);

  const styles: Record<string, LayerStyle> = {};
  for (const [id, style] of Object.entries(p.styles ?? {})) {
    const merged = mergeStyle(defaultLayerStyle(), style as DeepPartial<LayerStyle>);
    // Sub-rules and the fill override come from an untrusted file: reduce both
    // to the shapes the renderer is allowed to see.
    styles[id] = {
      ...merged,
      fillOverride: normalizeFillOverride(merged.fillOverride),
      rules: normalizeRules(merged.rules),
    };
  }
  const layerNames: Record<string, string> = {};
  for (const [id, name] of Object.entries(p.layerNames ?? {})) {
    if (typeof name === 'string') layerNames[id] = name;
  }
  const rawScale = (p.scale ?? null) as PlanScale | null;
  const denominator = Number(rawScale?.denominator);
  return {
    version: 1,
    name: typeof p.name === 'string' ? p.name : 'Imported',
    styles,
    background: mergeStyle(defaultBackground(), (p.background ?? undefined) as DeepPartial<BackgroundStyle>),
    order: Array.isArray(p.order) ? p.order.filter((x) => typeof x === 'string') : [],
    post: mergeStyle(defaultPost(), (p.post ?? undefined) as DeepPartial<PostStyle>),
    layerNames,
    // Left `undefined` when the file has none: positions are absolute page pt,
    // and `resolveAnnotations` defaults them against the *loaded* page, which
    // the importer does not know here.
    annotations: p.annotations ? normalizeAnnotations(p.annotations) : undefined,
    scale: Number.isFinite(denominator) && denominator > 0
      ? { denominator, detected: rawScale?.detected === true }
      : undefined,
    recentColors: Array.isArray(p.recentColors)
      ? p.recentColors
          .filter((c): c is string => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c))
          .slice(0, MAX_RECENT_COLORS)
      : [],
  };
}

/* ------------------------------------------------------------------ */
/* Re-keying an imported preset onto the loaded document                */
/* ------------------------------------------------------------------ */

export interface RetargetResult {
  /** The project re-keyed onto `doc`'s layer ids. */
  project: Project;
  /** Style entries in the file. */
  total: number;
  /** Entries whose id exists in `doc` (same document, or same numbering). */
  byId: number;
  /** Entries re-keyed through `layerNames` to a layer of the same name. */
  byName: number;
  /** Names (or ids) of the entries that matched nothing in `doc`. */
  unmatched: string[];
}

/**
 * Map an imported {@link Project} onto the layer ids of `doc`.
 *
 * Preset JSON is keyed by pdf.js OCG object ids, which are only stable within
 * one loaded document (see `PlanLayer.id`). Without this step, importing a
 * preset exported from another PDF — or from the same drawing re-exported by
 * the CAD tool — silently produced an all-default project: `styleFor()` falls
 * back to `defaultLayerStyle()` for unknown ids and `paintOrder()` drops them.
 * Callers should surface {@link RetargetResult.byName} / `unmatched` so the
 * user finds out.
 */
export function retargetProject(doc: PlanDocument, imported: Project): RetargetResult {
  const idsByName = new Map<string, string[]>();
  for (const layer of doc.layers) {
    const k = key(layer.name);
    const arr = idsByName.get(k);
    if (arr) arr.push(layer.id);
    else idsByName.set(k, [layer.id]);
  }

  const remap = new Map<string, string>();
  const takenByName = new Map<string, number>();
  const unmatched: string[] = [];
  let byId = 0;
  let byName = 0;

  for (const id of Object.keys(imported.styles)) {
    if (doc.layerById.has(id)) {
      remap.set(id, id);
      byId++;
      // Do not hand this document layer to a same-named entry as well.
      const k = key(doc.layerById.get(id)?.name ?? '');
      const list = idsByName.get(k);
      if (list) {
        const used = takenByName.get(k) ?? 0;
        const at = list.indexOf(id);
        if (at >= used) takenByName.set(k, at + 1);
      }
      continue;
    }
    const name = imported.layerNames?.[id];
    const k = name === undefined ? null : key(name);
    const list = k === null ? undefined : idsByName.get(k);
    if (!k || !list) {
      unmatched.push(name ?? id);
      continue;
    }
    const used = takenByName.get(k) ?? 0;
    const target = list[used];
    if (target === undefined) {
      unmatched.push(name ?? id);
      continue;
    }
    takenByName.set(k, used + 1);
    remap.set(id, target);
    byName++;
  }

  const styles: Record<string, LayerStyle> = {};
  for (const [id, style] of Object.entries(imported.styles)) {
    const target = remap.get(id);
    if (target) styles[target] = style;
  }
  const order: string[] = [];
  const seen = new Set<string>();
  for (const id of imported.order) {
    const target = remap.get(id) ?? (doc.layerById.has(id) ? id : undefined);
    if (target && !seen.has(target)) {
      seen.add(target);
      order.push(target);
    }
  }

  return {
    project: { ...imported, styles, order, layerNames: layerNameMap(doc) },
    total: Object.keys(imported.styles).length,
    byId,
    byName,
    unmatched,
  };
}

/** Layer ids in paint order, back to front — `order` first, then doc order. */
export function paintOrder(doc: PlanDocument, project: Project): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of project.order) {
    if (doc.layerById.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const layer of doc.layers) {
    if (!seen.has(layer.id)) {
      seen.add(layer.id);
      out.push(layer.id);
    }
  }
  return out;
}

/** The style for a layer, falling back to the default when unset. */
export function styleFor(project: Project, layerId: string): LayerStyle {
  return project.styles[layerId] ?? defaultLayerStyle();
}
