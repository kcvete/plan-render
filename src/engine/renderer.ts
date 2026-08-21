/**
 * The renderer.
 *
 * Pipeline for one output (or one tile of one output):
 *
 * ```
 *   background  →  layer 0 … layer n  →  grain + vignette  →  post grade
 *                     │
 *                     ├─ no effects, opacity 1  → painted straight onto the tile
 *                     └─ otherwise              → own buffer → effects → composite
 * ```
 *
 * Three things drive the design, all of them consequences of the sample plan
 * (47,957 items, 3370 × 2384 pt, 200 dpi = 9361 × 6622 px):
 *
 *  1. **Items are bucketed by layer once**, at construction. Filtering 48k items
 *     per layer per frame would be 11 full scans a frame.
 *  2. **Layers only get a buffer when they need one.** `skica hatchi` — the
 *     43,958-item layer — is normally effect-free and draws straight through.
 *  3. **Big outputs are tiled** with a padding margin wide enough for the
 *     widest effect, so the stitched result matches an untiled render exactly.
 *
 * Determinism is a hard requirement: no `Math.random()` anywhere below, and the
 * grade is integer maths rather than `ctx.filter`.
 */

import { paintOrder, styleFor } from '../core/project';
import type {
  CreateRenderer,
  LayerStyle,
  PlanDocument,
  PlanItem,
  Project,
  RenderFn,
  RenderOptions,
  RenderResult,
  Renderer,
  TreeSprite,
} from '../types';
import { TEXTURE_TILE_PT, getTexture, getTreeSprites, textureSizeFor } from './assets';
import { type BackgroundPaint, paintBackground, paintGlobalOverlay } from './background';
import { type BlurBackend, createBlurBackend } from './blur';
import {
  type AnyCanvas,
  type Ctx2D,
  CanvasPool,
  canvasFits,
  createCanvas,
  get2d,
  resetCtx,
  resizeCanvas,
  throwIfAborted,
  yieldToEventLoop,
} from './canvas';
import { blendToComposite } from './composite';
import { type EffectContext, applyEffects, effectPaddingPt, hasEffects, shadowReachPt } from './effects';
import { computeClosedFlags, paintLayerItems } from './layerPaint';
import { applyPost } from './post';
import { hashString } from './rng';
import { EMPTY_SYMBOL_PLAN, type SymbolPlan, drawSymbols, planSymbols, spriteSizeFor } from './symbols';
import { planTiles } from './tiles';

export const DEFAULT_MAX_TILE = 8192;
/** Upper bound on the effect margin, so a silly preset cannot explode tiling. */
const MAX_PAD_PT = 512;
/** Sprite variants generated per tree style. */
const SPRITE_VARIANTS = 8;

/* ------------------------------------------------------------------ */
/* Per-render preparation                                              */
/* ------------------------------------------------------------------ */

export interface LayerPrep {
  layerId: string;
  style: LayerStyle;
  items: readonly PlanItem[];
  /** Fill texture, already tinted by `fill.tint`. */
  texture: ImageBitmap | null;
  /** Page pt covered by one texture tile edge. */
  tilePt: number;
  symbols: SymbolPlan;
  sprites: readonly TreeSprite[];
  /** Stable per-layer seed for grain. */
  seed: number;
}

export interface Prepared {
  layers: LayerPrep[];
  background: BackgroundPaint;
  /** Output px per page pt. */
  scale: number;
  preview: boolean;
  /** Effect margin in page pt. */
  padPt: number;
}

export interface TileGeom {
  scale: number;
  viewportX: number;
  viewportY: number;
  /** Device offset of this canvas's origin within the full output. */
  originX: number;
  originY: number;
  width: number;
  height: number;
}

function setPageTransform(ctx: Ctx2D, g: TileGeom): void {
  ctx.setTransform(
    g.scale,
    0,
    0,
    g.scale,
    -g.viewportX * g.scale - g.originX,
    -g.viewportY * g.scale - g.originY,
  );
}

/** The blend a whole layer composites with, when it needs a buffer. */
function layerBlend(style: LayerStyle): GlobalCompositeOperation {
  const blend = style.fill.blend !== 'normal' ? style.fill.blend : style.stroke.blend;
  return blendToComposite(blend);
}

/* ------------------------------------------------------------------ */
/* Renderer                                                            */
/* ------------------------------------------------------------------ */

export class PlanRenderer implements Renderer {
  readonly doc: PlanDocument;

  private readonly itemsByLayer = new Map<string, PlanItem[]>();
  private readonly closedFlags: Uint8Array;
  private readonly pool = new CanvasPool();
  private readonly blur: BlurBackend;
  /** `layerId|JSON(symbols)` → plan. Circle selection is style-dependent. */
  private readonly symbolPlanCache = new Map<string, SymbolPlan>();
  private readonly tintCache = new Map<string, Promise<ImageBitmap>>();
  private disposed = false;

  constructor(doc: PlanDocument, preferWebGL: boolean) {
    this.doc = doc;
    for (const layer of doc.layers) this.itemsByLayer.set(layer.id, []);
    for (const item of doc.items) {
      let bucket = this.itemsByLayer.get(item.layerId);
      if (!bucket) {
        bucket = [];
        this.itemsByLayer.set(item.layerId, bucket);
      }
      bucket.push(item);
    }
    this.closedFlags = computeClosedFlags(doc.items);
    this.blur = createBlurBackend(preferWebGL);
  }

  /** Which blur backend is live — surfaced for diagnostics and tests. */
  get blurBackend(): 'webgl2' | 'canvas2d' {
    return this.blur.kind;
  }

  itemsFor(layerId: string): readonly PlanItem[] {
    return this.itemsByLayer.get(layerId) ?? [];
  }

  async render(project: Project, options: RenderOptions): Promise<RenderResult> {
    const geom = this.outputSize(options);
    const target = options.target ?? createCanvas(geom.width, geom.height);
    return await this.renderTo(target, project, options);
  }

  async renderTo(
    target: AnyCanvas,
    project: Project,
    options: RenderOptions,
  ): Promise<RenderResult> {
    if (this.disposed) throw new Error('plan-render: renderer disposed');
    const started = now();
    const { width, height, scale, viewport } = this.outputSize(options);
    const preview = options.preview === true;
    const maxTile = Math.max(256, options.maxTile ?? DEFAULT_MAX_TILE);

    const prepared = await this.prepare(project, scale, preview);
    throwIfAborted(options.signal);

    resizeCanvas(target, width, height);

    if (width <= maxTile && height <= maxTile) {
      this.renderTileInto(
        target,
        project,
        prepared,
        {
          scale,
          viewportX: viewport.x,
          viewportY: viewport.y,
          originX: 0,
          originY: 0,
          width,
          height,
        },
        options.signal,
      );
      options.onProgress?.(1);
    } else {
      if (!canvasFits(width, height)) {
        throw new Error(
          `plan-render: ${width}×${height} exceeds this browser's canvas limits. ` +
            `Use exportPng(), which streams tiles straight into a PNG without a full-size canvas.`,
        );
      }
      await this.renderTiled(target, project, prepared, {
        width,
        height,
        scale,
        viewport,
        maxTile,
        signal: options.signal,
        onProgress: options.onProgress,
      });
    }

    return {
      canvas: target,
      width,
      height,
      // `RenderResult.scale` is documented as page pt per output px.
      scale: 1 / scale,
      ms: now() - started,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pool.dispose();
    this.blur.dispose();
    this.symbolPlanCache.clear();
    this.tintCache.clear();
    this.itemsByLayer.clear();
  }

  /* ---------------- internals ---------------- */

  outputSize(options: RenderOptions): {
    width: number;
    height: number;
    scale: number;
    viewport: { x: number; y: number; width: number; height: number };
  } {
    const page = this.doc.pageSize;
    const viewport = options.viewport ?? { x: 0, y: 0, width: page.width, height: page.height };
    const scale = Math.max(0.01, options.dpi / 72);
    return {
      width: Math.max(1, Math.round(viewport.width * scale)),
      height: Math.max(1, Math.round(viewport.height * scale)),
      scale,
      viewport,
    };
  }

  /** Page-pt margin a tile must render beyond its own rectangle. */
  paddingPt(project: Project, preview: boolean): number {
    let pad = 0;
    for (const layerId of paintOrder(this.doc, project)) {
      const style = styleFor(project, layerId);
      if (!style.visible || style.opacity <= 0) continue;
      if (!preview) pad = Math.max(pad, effectPaddingPt(style.effects));
      else pad = Math.max(pad, shadowReachPt(style.effects.dropShadow));
      if (style.symbols.mode === 'trees') {
        const plan = this.symbolPlan(layerId, style);
        const reach =
          plan.maxRadius * style.symbols.scale * (1 + style.symbols.scaleJitter) * 1.2 +
          shadowReachPt(style.symbols.shadow);
        pad = Math.max(pad, reach);
      }
    }
    return Math.min(MAX_PAD_PT, pad);
  }

  private symbolPlan(layerId: string, style: LayerStyle): SymbolPlan {
    if (style.symbols.mode !== 'trees') return EMPTY_SYMBOL_PLAN;
    const key = `${layerId}|${JSON.stringify(style.symbols)}`;
    let plan = this.symbolPlanCache.get(key);
    if (!plan) {
      plan = planSymbols(this.itemsFor(layerId), style.symbols);
      this.symbolPlanCache.set(key, plan);
    }
    return plan;
  }

  async prepare(project: Project, scale: number, preview: boolean): Promise<Prepared> {
    const layers: LayerPrep[] = [];
    for (const layerId of paintOrder(this.doc, project)) {
      const style = styleFor(project, layerId);
      if (!style.visible || style.opacity <= 0) continue;
      const items = this.itemsFor(layerId);
      const plan = this.symbolPlan(layerId, style);
      if (items.length === 0 && plan.placements.length === 0) continue;

      let texture: ImageBitmap | null = null;
      if (style.fill.mode === 'texture') {
        const size = textureSizeFor(scale, style.fill.scale);
        const seed = hashString(layerId) ^ 0x51ed;
        const base = await getTexture({ kind: style.fill.textureId, seed, size });
        texture = style.fill.tint > 0 ? await this.tint(base, style.fill.color, style.fill.tint) : base;
      }

      let sprites: readonly TreeSprite[] = [];
      if (plan.placements.length > 0) {
        sprites = await getTreeSprites({
          set: style.symbols.spriteSet,
          seed: style.symbols.seed,
          size: spriteSizeFor(plan, style.symbols, scale),
          count: SPRITE_VARIANTS,
        });
      }

      layers.push({
        layerId,
        style,
        items,
        texture,
        tilePt: TEXTURE_TILE_PT * Math.max(0.05, style.fill.scale),
        symbols: plan,
        sprites,
        seed: hashString(layerId),
      });
    }

    let backgroundTexture: ImageBitmap | null = null;
    const bg = project.background;
    if (bg.mode === 'texture') {
      backgroundTexture = await getTexture({
        kind: bg.textureId,
        seed: bg.seed,
        size: textureSizeFor(scale, bg.scale),
      });
    }

    return {
      layers,
      background: {
        texture: backgroundTexture,
        tilePt: TEXTURE_TILE_PT * Math.max(0.05, bg.scale),
      },
      scale,
      preview,
      padPt: this.paddingPt(project, preview),
    };
  }

  private tint(base: ImageBitmap, color: string, amount: number): Promise<ImageBitmap> {
    const key = `${base.width}x${base.height}|${color}|${amount}`;
    let entry = this.tintCache.get(key);
    if (!entry) {
      entry = (async () => {
        const canvas = createCanvas(base.width, base.height);
        const ctx = get2d(canvas);
        ctx.drawImage(base, 0, 0);
        // `color` keeps the texture's luminance and adopts the style hue.
        ctx.globalCompositeOperation = 'color';
        ctx.globalAlpha = Math.min(1, amount);
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, base.width, base.height);
        resetCtx(ctx);
        return await createImageBitmap(canvas);
      })();
      this.tintCache.set(key, entry);
    }
    return entry;
  }

  /** Draw the whole scene into one canvas. Synchronous — all assets are ready. */
  renderTileInto(
    canvas: AnyCanvas,
    project: Project,
    prepared: Prepared,
    geom: TileGeom,
    signal?: AbortSignal,
  ): void {
    const ctx = get2d(canvas);
    resetCtx(ctx);
    ctx.clearRect(0, 0, geom.width, geom.height);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    const effectCtx: EffectContext = {
      blur: this.blur,
      pool: this.pool,
      scale: geom.scale,
      originX: geom.originX,
      originY: geom.originY,
      preview: prepared.preview,
    };

    setPageTransform(ctx, geom);
    paintBackground(
      ctx,
      project.background,
      this.doc.pageSize,
      prepared.background,
      geom.width,
      geom.height,
    );

    for (const prep of prepared.layers) {
      throwIfAborted(signal);
      const style = prep.style;
      const buffered = hasEffects(style.effects, prepared.preview) || style.opacity < 1;

      if (!buffered) {
        setPageTransform(ctx, geom);
        this.paintLayer(ctx, prep, geom);
        continue;
      }

      const buffer = this.pool.acquire(geom.width, geom.height);
      const bctx = get2d(buffer);
      resetCtx(bctx);
      bctx.lineJoin = 'round';
      bctx.lineCap = 'round';
      setPageTransform(bctx, geom);
      this.paintLayer(bctx, prep, geom);
      resetCtx(bctx);

      const composited = applyEffects(buffer, style.effects, effectCtx, prep.seed);

      resetCtx(ctx);
      ctx.globalAlpha = Math.max(0, Math.min(1, style.opacity));
      ctx.globalCompositeOperation = layerBlend(style);
      ctx.drawImage(composited, 0, 0);
      resetCtx(ctx);

      if (composited !== buffer) this.pool.release(composited);
      this.pool.release(buffer);
    }

    setPageTransform(ctx, geom);
    paintGlobalOverlay(ctx, project.background, this.doc.pageSize, geom.scale);
    resetCtx(ctx);

    applyPost(ctx, project.post, geom.width, geom.height);
    resetCtx(ctx);
  }

  private paintLayer(ctx: Ctx2D, prep: LayerPrep, geom: TileGeom): void {
    const style = prep.style;

    let pattern: CanvasPattern | null = null;
    if (style.fill.mode === 'texture' && prep.texture) {
      pattern = ctx.createPattern(prep.texture, 'repeat');
      if (pattern) {
        // The pattern matrix maps texel space onto *page points*, so the tile
        // is anchored to the page and never shifts between render tiles.
        const k = prep.tilePt / prep.texture.width;
        pattern.setTransform(new DOMMatrix().rotate(style.fill.rotation).scale(k));
      }
    }

    if (prep.items.length > 0) {
      paintLayerItems(ctx, prep.items, style, {
        scale: geom.scale,
        skip: prep.symbols.skip,
        fillPattern: pattern,
        closedFlags: this.closedFlags,
      });
    }

    if (prep.symbols.placements.length > 0 && prep.sprites.length > 0) {
      setPageTransform(ctx, geom);
      drawSymbols(ctx, prep.symbols, style.symbols, prep.sprites, { drawShadows: true });
    }
  }

  private async renderTiled(
    target: AnyCanvas,
    project: Project,
    prepared: Prepared,
    opts: {
      width: number;
      height: number;
      scale: number;
      viewport: { x: number; y: number; width: number; height: number };
      maxTile: number;
      signal?: AbortSignal;
      onProgress?: (fraction: number) => void;
    },
  ): Promise<void> {
    const padPx = Math.ceil(prepared.padPt * opts.scale);
    const plan = planTiles(opts.width, opts.height, opts.maxTile, padPx);
    const tctx = get2d(target);
    resetCtx(tctx);

    let done = 0;
    for (const tile of plan.tiles) {
      throwIfAborted(opts.signal);
      const cw = tile.w + tile.pad * 2;
      const ch = tile.h + tile.pad * 2;
      const canvas = this.pool.acquire(cw, ch);
      this.renderTileInto(
        canvas,
        project,
        prepared,
        {
          scale: opts.scale,
          viewportX: opts.viewport.x,
          viewportY: opts.viewport.y,
          originX: tile.ox - tile.pad,
          originY: tile.oy - tile.pad,
          width: cw,
          height: ch,
        },
        opts.signal,
      );
      resetCtx(tctx);
      tctx.drawImage(canvas, tile.pad, tile.pad, tile.w, tile.h, tile.ox, tile.oy, tile.w, tile.h);
      this.pool.release(canvas);
      done++;
      opts.onProgress?.(done / plan.tiles.length);
      await yieldToEventLoop();
    }
  }
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

export const createRenderer: CreateRenderer = async (doc, opts) => {
  return new PlanRenderer(doc, opts?.preferWebGL !== false);
};

/**
 * One renderer per document, reused across `render()` calls.
 *
 * Construction buckets 48k items and spins up a WebGL context; doing that per
 * call would dominate an interactive session. Callers that want explicit
 * lifetime control use {@link createRenderer} and `dispose()`.
 */
const rendererByDoc = new WeakMap<PlanDocument, PlanRenderer>();

export function sharedRenderer(doc: PlanDocument, preferWebGL = true): PlanRenderer {
  let renderer = rendererByDoc.get(doc);
  if (!renderer) {
    renderer = new PlanRenderer(doc, preferWebGL);
    rendererByDoc.set(doc, renderer);
  }
  return renderer;
}

export const render: RenderFn = async (doc, project, options) => {
  return await sharedRenderer(doc).render(project, options);
};
