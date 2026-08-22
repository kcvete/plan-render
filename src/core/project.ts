/**
 * Project (preset) defaults and (de)serialisation.
 *
 * Owned by core so that the engine, the UI and the preset files all agree on
 * one shape. Every field of {@link LayerStyle} has a default here, which is what
 * lets presets be sparse: a preset only names what it changes.
 */

import {
  type BackgroundStyle,
  type EffectStyle,
  type FillStyle,
  type LayerStyle,
  type PlanDocument,
  type PostStyle,
  type Project,
  type ShadowStyle,
  type StrokeStyle,
  type SymbolStyle,
  type TextHaloStyle,
  type TextStyle,
} from '../types';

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

type DeepPartial<T> = T extends (infer U)[]
  ? U[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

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
    project.styles[layer.id] = style;
  }

  project.background = mergeStyle(project.background, preset.background);
  project.post = mergeStyle(project.post, preset.post);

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
    styles[id] = mergeStyle(defaultLayerStyle(), style as DeepPartial<LayerStyle>);
  }
  const layerNames: Record<string, string> = {};
  for (const [id, name] of Object.entries(p.layerNames ?? {})) {
    if (typeof name === 'string') layerNames[id] = name;
  }
  return {
    version: 1,
    name: typeof p.name === 'string' ? p.name : 'Imported',
    styles,
    background: mergeStyle(defaultBackground(), (p.background ?? undefined) as DeepPartial<BackgroundStyle>),
    order: Array.isArray(p.order) ? p.order.filter((x) => typeof x === 'string') : [],
    post: mergeStyle(defaultPost(), (p.post ?? undefined) as DeepPartial<PostStyle>),
    layerNames,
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
