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

export function defaultLayerStyle(): LayerStyle {
  return {
    visible: true,
    opacity: 1,
    fill: defaultFill(),
    stroke: defaultStroke(),
    effects: defaultEffects(),
    symbols: defaultSymbols(),
  };
}

export function defaultBackground(): BackgroundStyle {
  return {
    mode: 'color',
    color: '#f2efe6',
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
  };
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

/** Deep-merge `patch` into `base`, replacing arrays wholesale. */
export function mergeStyle<T>(base: T, patch: DeepPartial<T> | undefined): T {
  if (patch === undefined || patch === null) return base;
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

export function serializeProject(project: Project): string {
  return JSON.stringify(project, null, 2);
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
  return {
    version: 1,
    name: typeof p.name === 'string' ? p.name : 'Imported',
    styles,
    background: mergeStyle(defaultBackground(), p.background as DeepPartial<BackgroundStyle>),
    order: Array.isArray(p.order) ? p.order.filter((x) => typeof x === 'string') : [],
    post: mergeStyle(defaultPost(), p.post as DeepPartial<PostStyle>),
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
