/**
 * The renderer.
 *
 * Pipeline for one output (or one tile of one output):
 *
 * ```
 *   background  →  pass 0 … pass n  →  grain + vignette  →  post grade
 *                     │
 *                     ├─ no effects, opacity 1  → straight onto the tile…
 *                     │                           …or, when the pass is heavy
 *                     │                           and paints `source-over`,
 *                     │                           into a cacheable buffer
 *                     └─ otherwise              → own buffer → effects → composite
 * ```
 *
 * A *pass* is a layer, or one of its colour sub-rules; see {@link LayerPass}
 * and {@link PlanRenderer.passesFor}, which is also where a rule's items are
 * put back into the layer's own paint order when they can be.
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

import { LruCache } from '../core/lru';
import {
  clipTargetsPass,
  firstMatchingRule,
  layerRules,
  paintOrder,
  patchRuleStyle,
  resolveClipLayer,
  resolveFillOverride,
  resolvePattern,
  ruleLayerStyle,
  styleFor,
} from '../core/project';
import { type HatchTile, hatchTiles } from '../assets/patterns';
import type {
  CreateRenderer,
  DeepPartial,
  LayerRule,
  LayerStyle,
  PlanDocument,
  PlanItem,
  Project,
  RenderOptions,
  RenderResult,
  Renderer,
  TreeSprite,
} from '../types';
import {
  TEXTURE_TILE_PT,
  getTexture,
  getTreeSprites,
  passTextureSeed,
  peekTexture,
  peekTreeSprites,
  textureReady,
  treeSpritesReady,
  resolveTintMode,
  textureSizeFor,
  tintTexture,
  type TintMode,
} from './assets';
import {
  annotationShapes,
  drawAnnotations,
  swatchAssetsFromPasses,
} from './annotations';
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
import {
  type ClipSource,
  buildClipSource,
  clipMaskKey,
  clipPaddingPt,
  paintSiteShadow,
  rasterizeClipMask,
} from './clip';
import { rgba } from './color';
import { blendToComposite } from './composite';
import { type EffectContext, applyEffects, effectPaddingPt, hasEffects, shadowReachPt } from './effects';
import {
  type FillPaintStep,
  type LayerBatches,
  buildLayerBatches,
  computeClosedFlags,
  computeLooseClosedFlags,
  paintLayerBatches,
} from './layerPaint';
import { applyPost } from './post';
import { hashString } from './rng';
import { EMPTY_SYMBOL_PLAN, type SymbolPlan, drawSymbols, planSymbols, spriteSizeFor } from './symbols';
import { planTiles } from './tiles';

export const DEFAULT_MAX_TILE = 8192;
/** Upper bound on the effect margin, so a silly preset cannot explode tiling. */
const MAX_PAD_PT = 512;
/**
 * Sprite variants generated per tree style.
 *
 * `'forest'` mode scatters thousands of crowns into one stand, and eight
 * variants repeat visibly at that count; fourteen is the point where the
 * repetition stops reading as a pattern. Cost is bounded by
 * `spriteSizeFor`'s 512² cap — 14 × (canopy + shadow) at 512² is 29 MB, inside
 * the sprite cache budget in `src/assets/sprites.ts`.
 */
const SPRITE_VARIANTS = 14;
/**
 * Byte budget for cached per-layer rasters (see {@link PlanRenderer.layerCache}).
 *
 * Sized from the pass count, not a fixed number of layers. The 320 MB this used
 * to be was derived as "eight 3360×2100 RGBA buffers", which predates the
 * colour sub-rule split: Moody now plans 18 passes, 17 of them buffered or
 * promoted, so a Retina 1680×1050 stage wants 17 × 3360 × 2100 × 4 ≈ 480 MB
 * and the old budget ran out partway down the paint order. 640 MB covers that
 * stage and a full-screen 16" MacBook (stage ≈ 2750 × 2100 device px, 394 MB).
 * Past the budget the cache evicts least-recently-used entries rather than
 * refusing the newcomer — see {@link PlanRenderer.storeRaster}.
 */
const LAYER_CACHE_BYTES = 640 * 1024 * 1024;
/**
 * Byte budget for tinted texture tiles. Keys are `(size, colour, amount)` and
 * both colour and amount are live inspector controls, so one drag of the Tint
 * slider used to mint ~100 permanent entries — 1.6 GB of 2048² bitmaps at
 * export scale. 64 MB still holds four 2048² tiles, which is more than any one
 * frame asks for.
 */
const TINT_CACHE_BYTES = 64 * 1024 * 1024;
/** …and a key cap, since at preview resolutions a tile is only ~16 KB. */
const TINT_CACHE_ENTRIES = 24;
/**
 * Rasterised hatch tiles. Tiny (a few hundred px square at most, capped by
 * {@link MAX_HATCH_TILE_PX}), but one per `(geometry, colour, resolution)` and a
 * spacing slider mints a new key per step, so the cache is bounded by count.
 */
const HATCH_TILE_ENTRIES = 48;
/** Device-pixel bounds on one hatch tile edge. */
const MIN_HATCH_TILE_PX = 3;
const MAX_HATCH_TILE_PX = 1024;
/** Symbol plans are cheap but per-`(layer, symbol style)`; a seed drag adds one each. */
const SYMBOL_PLAN_ENTRIES = 16;
/**
 * How much work an *unbuffered* pass has to represent before its finished
 * pixels are worth caching (see {@link PlanRenderer.rasterCache}).
 *
 * A pass with no effects paints straight onto the tile, which used to be the
 * cheapest thing the renderer could do — and stopped being so once
 * `vegetacija` started planting 1,090 sprites (24 ms of `drawImage` per frame
 * on a Metal GPU) and `plastnice1m` started replaying 312 contour polylines
 * that carry 592,192 words of path data between them (8 ms). Those two alone
 * were most of a 40 ms warm frame. Serving them from a cached raster costs one
 * full-viewport `drawImage` instead — ~1 ms at 1680×1050.
 *
 * ## Why this is an estimate and not a measurement
 *
 * The obvious implementation times each pass and promotes the expensive ones.
 * It also breaks `render(p) === render(p)`: a promoted pass paints onto
 * transparency and is composited, and while `over` is associative — so the
 * result is the same picture — 8-bit compositing rounds, so the frame *after*
 * the promotion differs from the frame before it by a least significant bit
 * here and there. The engine test hashes two consecutive renders for exactly
 * this reason, and it is right to.
 *
 * So the decision has to be a pure function of the pass, taken before the
 * first frame and never revisited: every frame then goes down the same path —
 * including an export tile, which buffers a promoted pass exactly the same way
 * and simply throws the buffer away afterwards.
 *
 * ## The estimate
 *
 * Work is counted in *path words* — `Float32Array` entries in `PlanItem.path`
 * — with sprites and text runs converted to the same currency by
 * {@link SPRITE_WORK} / {@link TEXT_WORK}. Measured on the sample at
 * 1680×1050 on a Metal GPU, one millisecond of direct painting is roughly
 * 60,000 words:
 *
 * | pass | words | measured |
 * | --- | --- | --- |
 * | `12R` plastnice1m | 592,192 | 8 ms |
 * | `11R#sh-hatch` | 263,226 | 5 ms |
 * | `5R` skica (+144 labels) | 11,303 + text | 4 ms |
 * | `15R` vegetacija (1,090 sprites) | 27,326 + sprites | 24 ms |
 * | `13R` suhozidi | 1,807 | ~0 ms |
 * | `5R#sk-orange` | 1,779 | ~0 ms |
 *
 * 150,000 words ≈ 2.5 ms is comfortably above the ~1 ms a composite costs and
 * an order of magnitude clear of every trivial pass on the plan.
 */
const DIRECT_CACHE_MIN_WORK = 150_000;
/**
 * One sprite, in path words. A placement is two `drawImage` calls (shadow and
 * canopy) plus a transform; `vegetacija`'s 24 ms over 1,090 placements works
 * out at ~1,300 words each against the same 60,000-words-per-ms yardstick.
 */
const SPRITE_WORK = 1_300;
/**
 * One text run, in path words. A label is a `measureText`, a halo
 * `strokeText` and a `fillText` in a substituted system face; `skica`'s 4 ms
 * over 144 labels puts it near 1,600.
 */
const TEXT_WORK = 1_600;

/* ------------------------------------------------------------------ */
/* Per-render preparation                                              */
/* ------------------------------------------------------------------ */

/**
 * One paint pass: a layer, or one of its colour sub-rules.
 *
 * A layer with no `rules` is exactly one pass, which is the old behaviour. With
 * rules it becomes the base pass (everything no rule claimed) followed by one
 * pass per rule, **in rule order** — so a rule's material sits on top of the
 * layer's own. Each pass carries a full {@link LayerStyle}, so textures,
 * effects, blends and symbols all apply per rule rather than per layer.
 */
export interface LayerPass {
  layerId: string;
  /** `null` for the base pass, otherwise {@link LayerRule.id}. */
  ruleId: string | null;
  /** Cache key: `layerId` for the base pass, `layerId|#ruleId` for a rule. */
  key: string;
  /**
   * Identity of the layer's rule *matches*. The item split depends on these but
   * not on the rules' styles, and a rule's own `style` no longer carries them —
   * so caches keyed by `key` need this to notice a re-matched rule.
   */
  rulesKey: string;
  style: LayerStyle;
  items: readonly PlanItem[];
}

export interface LayerPrep {
  layerId: string;
  /** `null` for a layer's base pass; see {@link LayerPass}. */
  ruleId: string | null;
  /** Per-pass cache key (`layerId`, or `layerId|#ruleId`). */
  key: string;
  /** See {@link LayerPass.rulesKey}. */
  rulesKey: string;
  style: LayerStyle;
  items: readonly PlanItem[];
  /** Fill texture, already tinted by `fill.tint`. */
  texture: ImageBitmap | null;
  /** Page pt covered by one texture tile edge. */
  tilePt: number;
  symbols: SymbolPlan;
  sprites: readonly TreeSprite[];
  /** Stable per-pass seed for grain. */
  seed: number;
  /**
   * This pass's composite is masked by {@link Prepared.clip}.
   *
   * Decided once per frame from `project.clip.affectsLayers`. A clipped pass is
   * always buffered — the mask is `destination-in`'d onto the finished raster,
   * which is the only way a feathered cut can also carry the pass's own effects.
   */
  clipped: boolean;
}

/** Engine-only extras accepted by {@link PlanRenderer.renderTo} on top of the contract options. */
export interface InteractiveRenderOptions extends RenderOptions {
  /**
   * Let `prepare` substitute an already-generated resolution of a texture
   * instead of waiting for the exact one (which may be synthesising in a
   * worker). The exact assets are requested in the background and
   * {@link PlanRenderer.lastStaleAssets} resolves when they are ready, so the
   * caller can paint again. Never set for exports.
   */
  allowStaleTextures?: boolean;
  /**
   * Skip the paper/background pass so the layers land on transparency.
   * Used by the layered-PDF export (`src/export/pdfExport.ts`), which needs one
   * alpha raster per layer to stack as its own optional-content group.
   */
  transparent?: boolean;
  /** Skip the page-wide grain + vignette overlay (same caller). */
  skipOverlay?: boolean;
  /**
   * Skip the annotation pass. Every render that is *part of* a page — a layer
   * raster for an export, the background sheet — must set this, or the north
   * arrow would be baked into each of them as well as drawn on the page.
   */
  skipAnnotations?: boolean;
}

/** What a single `renderTileInto` call is allowed to paint. */
export interface TilePaintFlags {
  /** Leave the tile transparent instead of painting the paper. */
  transparent?: boolean;
  /** Skip the global grain + vignette overlay. */
  skipOverlay?: boolean;
  /**
   * Skip the north arrow / scale bar / legend pass. Set by the layered-PDF
   * export, which writes those as their own vector optional-content group
   * rather than baking them into a layer raster.
   */
  skipAnnotations?: boolean;
}

export interface Prepared {
  layers: LayerPrep[];
  /** True when some texture was substituted (see `allowStaleTextures`). */
  stale: boolean;
  background: BackgroundPaint;
  /** Output px per page pt. */
  scale: number;
  preview: boolean;
  /** Effect margin in page pt. */
  padPt: number;
  /**
   * The resolved site boundary, or `null` when the project has no clip (or its
   * boundary layer is not in this document). Carries the site shadow too.
   */
  clip: ClipSource | null;
}

/** Wall-clock breakdown of the most recent `renderTileInto`, for profiling. */
export interface RenderProfile {
  prepareMs: number;
  backgroundMs: number;
  layers: { layerId: string; buffered: boolean; paintMs: number; effectsMs: number; compositeMs: number }[];
  overlayMs: number;
  postMs: number;
  totalMs: number;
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
  /**
   * The sub-rect of this tile the caller is going to keep, in device px.
   * Export tiles are rendered with an effect-padding margin that is cropped
   * off on copy-out; naming it here lets the post grade skip reading back and
   * writing pixels that are about to be discarded. Defaults to the whole tile.
   */
  contentX?: number;
  contentY?: number;
  contentW?: number;
  contentH?: number;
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

/**
 * Does every mark this style makes composite `source-over`?
 *
 * `paintLayerBatches` takes its composite from `fill.blend` / `stroke.blend`
 * per batch; text is drawn `source-over` unconditionally, and so are symbol
 * sprites and the forest floor. So the two blend fields answer for the whole
 * pass — which is what decides whether the pass may be rasterised on its own
 * and composited later (see {@link DIRECT_CACHE_MIN_WORK}).
 */
function paintsSourceOver(style: LayerStyle): boolean {
  return (
    blendToComposite(style.fill.blend) === 'source-over' &&
    blendToComposite(style.stroke.blend) === 'source-over'
  );
}

/** A layer's items partitioned by the first rule that claims each. */
interface RuleSplit {
  /** Items no rule claimed — painted by the base layer style. */
  base: PlanItem[];
  /** `ruleId` → the items that rule claimed, in paint order. */
  byRule: Map<string, PlanItem[]>;
  /**
   * Owner of each item, aligned with the *layer's* item array: the rule id that
   * claimed it, or `null` for the base pass. This is what lets
   * {@link PlanRenderer.passesFor} rebuild the layer's source order without a
   * second match pass or a sort over 44k items.
   */
  owners: (string | null)[];
}

/** Identity of a rule list's *matching*, ignoring the styles. */
function rulesMatchKey(rules: readonly LayerRule[]): string {
  if (rules.length === 0) return '';
  return JSON.stringify(rules.map((r) => [r.id, r.match]));
}

/** Structural equality over the plain-data style trees. */
function sameStyle(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => sameStyle(v, b[i]));
  }
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every(
    (k) =>
      Object.hasOwn(b as object, k) &&
      sameStyle((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}

/**
 * The rules that actually change how their items paint.
 *
 * `+ Rule` in the inspector's colour census creates a rule with an empty style
 * patch, so `ruleLayerStyle` gives back the layer's own style — but *splitting*
 * a layer is not free of consequence even when the styles agree: the claimed
 * items are lifted out of the base pass and repainted after it, symbol planning
 * is per-pass, and the grain/texture seed is keyed on the pass. Adding an inert
 * rule would therefore change the frame. Dropping such a rule from the split
 * keeps "add a rule, then edit it" pixel-stable until the first edit.
 */
function activeRules(style: LayerStyle, rules: readonly LayerRule[]): readonly LayerRule[] {
  if (rules.length === 0) return rules;
  const base = { ...style, rules: [] };
  const kept = rules.filter((rule) => !sameStyle(ruleLayerStyle(style, rule), base));
  return kept.length === rules.length ? rules : kept;
}

/** First matching rule wins; everything else falls through to the base pass. */
function splitItemsByRule(items: readonly PlanItem[], rules: readonly LayerRule[]): RuleSplit {
  const byRule = new Map<string, PlanItem[]>();
  for (const rule of rules) byRule.set(rule.id, []);
  const base: PlanItem[] = [];
  const owners: (string | null)[] = new Array<string | null>(items.length);
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as PlanItem;
    const rule = firstMatchingRule(item, rules);
    owners[i] = rule ? rule.id : null;
    if (rule) byRule.get(rule.id)?.push(item);
    else base.push(item);
  }
  return { base, byRule, owners };
}

/**
 * Cap on how many passes one layer's source-order interleave may produce.
 *
 * On the sample the colour rules line up with the content stream almost
 * perfectly — `skica hatchi`'s four materials over 43,958 items make **15**
 * runs, `skica` 14, `Ceste_obm_Buffer` 5, `vodotoki` 2 — because CAD writes a
 * material out in one go. A pathological file could alternate colours per item
 * and mint 44,000 passes, each with its own batch build and cache entry, so
 * past this many runs the layer falls back to one pass per rule (grouped, the
 * pre-interleave order). The fallback is a worse *picture*, not a broken one,
 * and nothing in the sample or in any built-in preset comes near it.
 */
const MAX_INTERLEAVED_PASSES = 48;

/**
 * May this pass's items be mixed back into the layer's source order?
 *
 * Only a pass that paints **straight onto the tile** can be: one that needs a
 * buffer has its effects applied to its own silhouette, and cutting it into
 * source-order runs would feather (or shadow, or grain) each run separately.
 * Symbols are excluded for a different reason — the sprite bitmap size is
 * derived from the pass's own largest canopy (`spriteSizeFor`), so splitting a
 * symbol pass would ask the asset worker for a different resolution per run.
 *
 * `hasEffects` is asked with `preview: false` on purpose. It answers "yes" to
 * strictly more styles that way, so the pass list — and therefore every cache
 * key derived from it — does not change shape between a preview frame and a
 * full-quality one.
 */
function interleavablePass(style: LayerStyle): boolean {
  return (
    style.opacity >= 1 && style.symbols.mode === 'none' && !hasEffects(style.effects, false)
  );
}

/**
 * Do two *interleavable* styles put the same marks on the page?
 *
 * Narrower than {@link sameStyle} on purpose. A pass that qualifies for
 * interleaving has no effects, full opacity and no symbols, so what
 * `buildLayerBatches` and `paintLayerBatches` actually read is exactly these
 * four fields. Comparing the whole tree instead would keep two runs apart over
 * a `grainScale` that never reaches a pixel, or an unused shadow blur — and
 * keeping them apart is not free (see {@link ownerRuns}).
 */
function samePaint(a: LayerStyle, b: LayerStyle): boolean {
  return (
    resolveFillOverride(a) === resolveFillOverride(b) &&
    sameStyle(a.fill, b.fill) &&
    sameStyle(a.stroke, b.stroke) &&
    sameStyle(a.text, b.text)
  );
}

/** One owner of a layer's items: the base pass, or one of its rules. */
interface PassOwner {
  /** `null` for the base pass, otherwise {@link LayerRule.id}. */
  id: string | null;
  style: LayerStyle;
  items: readonly PlanItem[];
}

/** A contiguous stretch of one owner's items, in the layer's own paint order. */
interface OwnerRun {
  owner: PassOwner;
  items: PlanItem[];
}

/**
 * Rebuild the layer's paint order across a block of owners.
 *
 * Items belonging to owners *outside* the block are skipped without breaking a
 * run: they paint in their own pass either before or after the whole block, so
 * their position among the block's items is not a constraint.
 *
 * Adjacent runs whose owners paint the same way are merged, and the merge is
 * what makes an inert rule *free* rather than merely cheap. Two passes that
 * paint identical marks are not the same picture as one: `buildLayerBatches`
 * only merges consecutive items into a shared `Path2D` **within** a pass, and
 * two `stroke()` calls at 30% alpha darken where they overlap in a way one
 * call over the union does not. Merging the runs back together removes the
 * seam entirely.
 */
function ownerRuns(
  items: readonly PlanItem[],
  owners: readonly (string | null)[],
  block: readonly PassOwner[],
): OwnerRun[] {
  const byId = new Map<string | null, PassOwner>();
  for (const owner of block) byId.set(owner.id, owner);

  const runs: OwnerRun[] = [];
  let current: OwnerRun | null = null;
  // The owner the *previous item* belonged to, which is not the same thing as
  // `current.owner` once a run has been merged into its predecessor. Comparing
  // against it is what keeps `samePaint` — a deep walk of two style subtrees —
  // to one call per run boundary rather than one per item.
  let previousOwner: PassOwner | null = null;
  for (let i = 0; i < items.length; i++) {
    const owner = byId.get(owners[i] ?? null);
    if (!owner) continue;
    if (owner !== previousOwner) {
      const last = runs[runs.length - 1];
      if (last && samePaint(last.owner.style, owner.style)) {
        current = last;
      } else {
        current = { owner, items: [] };
        runs.push(current);
      }
      previousOwner = owner;
    }
    (current as OwnerRun).items.push(items[i] as PlanItem);
  }
  return runs;
}

/** The cache key a whole owner uses when it paints as a single pass. */
function ownerKey(layerId: string, ownerId: string | null): string {
  return ownerId === null ? layerId : `${layerId}|#${ownerId}`;
}

/**
 * Turn a layer's owners into the passes that actually paint.
 *
 * Owners that can be interleaved and sit next to each other in the grouped
 * order form a *block*; a block is re-cut into source-order runs (see
 * {@link ownerRuns}). Everything else emits one pass, in place — which keeps a
 * buffered rule painting over the base pass exactly as it did before.
 *
 * Pass keys stay stable: an owner that produces a single run keeps the plain
 * `layerId|#ruleId`, so a layer whose rules do not interleave (every built-in
 * preset, as it happens — their rules all carry feather or a shadow, which
 * makes each one a barrier) has byte-identical cache keys to before. Only an
 * owner cut into several runs gets the `~n` ordinal, and it gets it on every
 * run including the first, so the keys do not shift when a run appears or
 * disappears at the front.
 */
function expandOwners(
  layerId: string,
  rulesKey: string,
  items: readonly PlanItem[],
  itemOwners: readonly (string | null)[],
  owners: readonly PassOwner[],
): LayerPass[] {
  const passes: LayerPass[] = [];
  const emit = (owner: PassOwner, passItems: readonly PlanItem[], ordinal: number | null): void => {
    const base = ownerKey(layerId, owner.id);
    passes.push({
      layerId,
      ruleId: owner.id,
      key: ordinal === null ? base : `${base}~${ordinal}`,
      rulesKey,
      style: owner.style,
      items: passItems,
    });
  };

  for (let i = 0; i < owners.length; ) {
    const owner = owners[i] as PassOwner;
    if (!interleavablePass(owner.style)) {
      emit(owner, owner.items, null);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < owners.length && interleavablePass((owners[j] as PassOwner).style)) j++;
    const block = owners.slice(i, j);
    i = j;
    if (block.length === 1) {
      emit(block[0] as PassOwner, (block[0] as PassOwner).items, null);
      continue;
    }
    const runs = ownerRuns(items, itemOwners, block);
    if (runs.length > MAX_INTERLEAVED_PASSES) {
      for (const member of block) emit(member, member.items, null);
      continue;
    }
    const ordinals = new Map<PassOwner, number>();
    const totals = new Map<PassOwner, number>();
    for (const run of runs) totals.set(run.owner, (totals.get(run.owner) ?? 0) + 1);
    for (const run of runs) {
      const n = ordinals.get(run.owner) ?? 0;
      ordinals.set(run.owner, n + 1);
      emit(run.owner, run.items, (totals.get(run.owner) ?? 1) > 1 ? n : null);
    }
  }
  return passes;
}

export interface SoloOptions {
  /** `false` suppresses strokes — on the layer *and* on its rules. */
  strokes?: boolean;
  /**
   * Narrow the render to a single {@link LayerPass}: `null` is the layer's base
   * pass (everything no rule claimed), a rule id is that rule's pass, and
   * `undefined` (the default) is the whole layer.
   *
   * The layered-PDF export needs this: a layer whose *rule* asks for a texture
   * or an inner shadow has to raster that pass on its own, while the rest of
   * the layer stays live vector linework.
   */
  onlyPass?: string | null;
}

/**
 * The rule list a solo render should carry.
 *
 * Muting a rule (`visible: false`) is not the same as deleting it: the items it
 * claimed stay claimed, so they drop out of the render instead of falling back
 * to the base style. That is exactly what isolating one pass needs — and a
 * catch-all rule appended last mutes the base pass the same way.
 */
function soloRules(style: LayerStyle, opts: SoloOptions): LayerRule[] {
  const rules = layerRules(style);
  const hide: DeepPartial<LayerStyle> = { visible: false };
  const noStrokes: DeepPartial<LayerStyle> = { stroke: { enabled: false } };
  const out = rules.map((rule) => {
    if (opts.onlyPass !== undefined && rule.id !== opts.onlyPass) return patchRuleStyle(rule, hide);
    return opts.strokes === false ? patchRuleStyle(rule, noStrokes) : rule;
  });
  if (opts.onlyPass !== undefined && opts.onlyPass !== null) {
    out.push({ id: '__base__', name: 'base', match: {}, style: hide });
  }
  return out;
}

/**
 * A copy of `project` in which only `layerId` paints, at full opacity and in
 * `normal` blend. Backs {@link PlanRenderer.renderLayerToCanvas}.
 */
export function soloProject(
  project: Project,
  layerId: string,
  opts: SoloOptions = {},
): Project {
  const style = styleFor(project, layerId);
  const solo: LayerStyle = {
    ...style,
    visible: true,
    opacity: 1,
    fill: { ...style.fill, blend: 'normal' },
    stroke: {
      ...style.stroke,
      blend: 'normal',
      enabled: opts.strokes === false ? false : style.stroke.enabled,
    },
    rules: soloRules(style, opts),
  };
  const styles: Record<string, LayerStyle> = {};
  for (const [id, s] of Object.entries(project.styles)) {
    styles[id] = id === layerId ? solo : { ...s, visible: false };
  }
  styles[layerId] = solo;
  return { ...project, styles, order: [layerId] };
}

/* ------------------------------------------------------------------ */
/* Renderer                                                            */
/* ------------------------------------------------------------------ */

export class PlanRenderer implements Renderer {
  readonly doc: PlanDocument;

  private readonly itemsByLayer = new Map<string, PlanItem[]>();
  private readonly closedFlags: Uint8Array;
  /**
   * `closedFlags` recomputed with the 2 pt gap tolerance `fillOverride:
   * 'closed'` wants. Built on first use — most projects never ask for it, and
   * it is a second full pass over 48k path buffers.
   */
  private looseFlags: Uint8Array | null = null;
  private readonly pool = new CanvasPool();
  private readonly blur: BlurBackend;
  /** `passKey|JSON(symbols)` → plan. Circle selection is style-dependent. */
  private readonly symbolPlanCache = new LruCache<SymbolPlan>({ maxCost: SYMBOL_PLAN_ENTRIES });
  /**
   * `layerId|JSON(matches)` → the layer's items split by rule. Matching is a
   * scan of up to 44k items against every rule, and `paddingPt` + `prepare`
   * both ask for it, so it is memoised on the matches alone (rule *styles*
   * change constantly while a slider is dragged; the split does not).
   */
  private readonly splitCache = new Map<string, { key: string; split: RuleSplit }>();
  /** Single-entry memo of {@link passesFor}, keyed by project identity. */
  private passMemo: { project: Project; passes: LayerPass[] } | null = null;
  /**
   * `size|colour|amount` → tinted texture. Bounded, and evicted bitmaps are
   * closed rather than left to the GC — but only once no render or export is
   * in flight, since a `Prepared` built earlier still points at them.
   */
  private readonly tintCache = new LruCache<Promise<ImageBitmap>>({
    maxCost: TINT_CACHE_BYTES,
    maxEntries: TINT_CACHE_ENTRIES,
    minEntries: 2,
    onEvict: (entry) => this.closeWhenIdle(entry),
  });
  /** Renders/exports currently holding a `Prepared` (see {@link beginJob}). */
  private jobs = 0;
  private pendingClose: Promise<ImageBitmap>[] = [];
  /**
   * Batched `Path2D` geometry per pass. The build is pure JS over up to 44k
   * items (~40 ms) and depends only on style + hairline width, not on the view,
   * so it survives pans, zooms (for stroke-less layers) and edits to *other*
   * layers.
   */
  private readonly batchCache = new Map<string, { key: string; built: LayerBatches }>();
  /**
   * Finished (painted + effects applied) rasters of buffered layers, keyed by
   * everything that feeds them. A slider on one layer then re-rasterises that
   * layer alone and re-composites the rest from here. Bounded by
   * {@link LAYER_CACHE_BYTES}; entries are pool canvases held as "busy".
   */
  private readonly rasterCache = new Map<
    string,
    { key: string; canvas: AnyCanvas; bytes: number; used: number }
  >();
  private rasterCacheBytes = 0;
  /** Monotonic tick stamped on every cache hit and store, for LRU eviction. */
  private rasterCacheClock = 0;
  /**
   * Per-pass geometry census — path words and text runs — behind
   * {@link directWorkFor}. Depends only on the pass's items, so it survives
   * every style edit and is rebuilt only when the rule split changes.
   */
  private readonly geometryWork = new Map<string, { key: string; words: number; texts: number }>();
  /**
   * The clip mask for the tile currently being painted. One entry, not a map:
   * the mask is per output geometry and every clipped pass in a frame shares it,
   * so a second entry could only ever be the *previous* tile's.
   */
  private clipMaskEntry: { key: string; canvas: AnyCanvas } | null = null;
  /** Memo of {@link buildClipSource} — it walks all 48k items to find the boundary. */
  private clipMemo: { key: string; source: ClipSource | null } | null = null;
  /** `tileKey|WxH` → rasterised hatch tile. See {@link HATCH_TILE_ENTRIES}. */
  private readonly hatchCache = new LruCache<AnyCanvas>({ maxCost: HATCH_TILE_ENTRIES });
  /** Set to `false` to disable the per-layer raster cache (tests, low memory). */
  layerCache = true;
  /**
   * Resolves once the exact-resolution assets the last `allowStaleTextures`
   * render substituted have been generated; `null` when nothing was stale.
   */
  lastStaleAssets: Promise<void> | null = null;
  private disposed = false;
  /** Breakdown of the last frame — diagnostics only. */
  lastProfile: RenderProfile | null = null;
  /**
   * Force the GPU-backed 2D context to flush after every stage so the profile
   * attributes time to the stage that did the work rather than to whichever
   * stage first read pixels back. Profiling only — it slows the frame down.
   */
  profileSync = false;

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

  async render(project: Project, options: InteractiveRenderOptions): Promise<RenderResult> {
    const geom = this.outputSize(options);
    const target = options.target ?? createCanvas(geom.width, geom.height);
    return await this.renderTo(target, project, options);
  }

  /**
   * Render **one layer alone** onto a transparent canvas.
   *
   * The layered-PDF export needs each layer as its own alpha raster so it can
   * stack them as optional-content groups; this is the entry point for that.
   * Everything but `layerId` is hidden, the paper and the page-wide
   * grain/vignette overlay are skipped, and the layer's own `opacity` / `blend`
   * are neutralised — the PDF re-applies those through an `ExtGState`, which
   * keeps the raster composable against whatever ends up underneath it.
   *
   * Per-layer *effects* (feather, shadows, grain), textures and tree sprites
   * are still baked in: they are exactly the parts a vector export cannot
   * express.
   *
   * @param dpiOrOptions `dpi` on its own, or the usual {@link RenderOptions}
   *        (`viewport` crops the raster to the layer's bounds).
   */
  async renderLayerToCanvas(
    project: Project,
    layerId: string,
    dpiOrOptions: number | RenderOptions,
    opts: SoloOptions = {},
  ): Promise<RenderResult> {
    const options: RenderOptions =
      typeof dpiOrOptions === 'number' ? { dpi: dpiOrOptions } : dpiOrOptions;
    return await this.renderTo(createCanvas(1, 1), soloProject(project, layerId, opts), {
      ...options,
      target: undefined,
      transparent: true,
      skipOverlay: true,
      skipAnnotations: true,
    });
  }

  async renderTo(
    target: AnyCanvas,
    project: Project,
    options: InteractiveRenderOptions,
  ): Promise<RenderResult> {
    if (this.disposed) throw new Error('plan-render: renderer disposed');
    this.beginJob();
    try {
      return await this.renderToInner(target, project, options);
    } finally {
      this.endJob();
    }
  }

  private async renderToInner(
    target: AnyCanvas,
    project: Project,
    options: InteractiveRenderOptions,
  ): Promise<RenderResult> {
    const started = now();
    const { width, height, scale, viewport } = this.outputSize(options);
    const preview = options.preview === true;
    const maxTile = Math.max(256, options.maxTile ?? DEFAULT_MAX_TILE);
    const flags: TilePaintFlags = {
      transparent: options.transparent === true,
      skipOverlay: options.skipOverlay === true,
      skipAnnotations: options.skipAnnotations === true,
    };

    const tPrep = now();
    const prepared = await this.prepare(project, scale, preview, options.allowStaleTextures === true);
    const prepareMs = now() - tPrep;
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
        true,
        flags,
      );
      options.onProgress?.(1);
      if (this.lastProfile) this.lastProfile.prepareMs = prepareMs;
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
        flags,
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
    this.tintCache.clear(true);
    this.jobs = 0;
    this.flushClose();
    this.itemsByLayer.clear();
    this.batchCache.clear();
    this.splitCache.clear();
    this.passMemo = null;
    this.rasterCache.clear();
    this.rasterCacheBytes = 0;
    this.geometryWork.clear();
    this.clipMaskEntry = null;
    this.clipMemo = null;
    this.hatchCache.clear();
  }

  /** Drop cached per-layer rasters and geometry batches (e.g. on memory pressure). */
  clearLayerCache(): void {
    for (const entry of this.rasterCache.values()) this.pool.release(entry.canvas);
    this.rasterCache.clear();
    this.rasterCacheBytes = 0;
    this.batchCache.clear();
    this.splitCache.clear();
    this.passMemo = null;
    this.geometryWork.clear();
    if (this.clipMaskEntry) this.pool.release(this.clipMaskEntry.canvas);
    this.clipMaskEntry = null;
    this.clipMemo = null;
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

  /**
   * The paint passes for a project, back to front — the single place layers and
   * their colour sub-rules are expanded. Memoised on project identity, since
   * `paddingPt` and `prepare` both walk it for the same frame and the store
   * hands out a fresh `Project` object per edit.
   *
   * ## Rule passes paint in source order where they can
   *
   * The obvious expansion — base pass, then one pass per rule — has a defect
   * that shows up the first time somebody uses the feature: **adding a rule
   * moves pixels that the rule has nothing to say about.** Splitting a layer
   * lifts the claimed items out of the stream and repaints them after
   * everything the rule did *not* claim, so on `skica hatchi` a rule that
   * merely recolours the pink hatch also promotes all 43,642 of those strokes
   * from under the green area fills to over them. The inspector's colour
   * census invites exactly that: click a swatch, get a rule, watch the drawing
   * rearrange itself before you have changed a single colour.
   *
   * So passes that draw straight onto the tile ({@link interleavablePass}) are
   * put back in the layer's own paint order, cut at the points where the owner
   * changes. A rule whose style matches what would have painted anyway is then
   * pixel-identical to no rule at all, and a rule that *does* change something
   * changes only that. Passes that need a buffer keep the old grouped
   * behaviour — their effects are defined over the whole pass — and they act as
   * barriers, so a buffered rule still lands on top of the base pass exactly as
   * before.
   */
  passesFor(project: Project): LayerPass[] {
    if (this.passMemo && this.passMemo.project === project) return this.passMemo.passes;
    const passes: LayerPass[] = [];
    for (const layerId of paintOrder(this.doc, project)) {
      const style = styleFor(project, layerId);
      if (!style.visible || style.opacity <= 0) continue;
      const items = this.itemsFor(layerId);
      const rules = activeRules(style, layerRules(style));
      if (rules.length === 0) {
        passes.push({ layerId, ruleId: null, key: layerId, rulesKey: '', style, items });
        continue;
      }
      const rulesKey = rulesMatchKey(rules);
      const split = this.splitFor(layerId, items, rules, rulesKey);

      // The owners, in the order the grouped expansion would have used: base
      // first, then the rules. An empty owner is dropped — it paints nothing
      // but still costs a buffer, an effects run and a full-viewport composite
      // every frame, and splitting a layer by colour routinely leaves one.
      const owners: PassOwner[] = [];
      if (split.base.length > 0) {
        // The base pass must not re-split: strip the rules it was split by.
        owners.push({ id: null, style: { ...style, rules: [] }, items: split.base });
      }
      for (const rule of rules) {
        const ruleStyle = ruleLayerStyle(style, rule);
        // A rule can mute itself the same way a layer can — the items it
        // claimed stay claimed, so muting a rule hides them rather than
        // dropping them back into the base pass.
        if (!ruleStyle.visible || ruleStyle.opacity <= 0) continue;
        const ruleItems = split.byRule.get(rule.id) ?? [];
        if (ruleItems.length === 0) continue;
        owners.push({ id: rule.id, style: ruleStyle, items: ruleItems });
      }

      for (const pass of expandOwners(layerId, rulesKey, items, split.owners, owners)) {
        passes.push(pass);
      }
    }
    this.passMemo = { project, passes };
    return passes;
  }

  private splitFor(
    layerId: string,
    items: readonly PlanItem[],
    rules: readonly LayerRule[],
    rulesKey: string,
  ): RuleSplit {
    const cached = this.splitCache.get(layerId);
    if (cached && cached.key === rulesKey) return cached.split;
    const split = splitItemsByRule(items, rules);
    this.splitCache.set(layerId, { key: rulesKey, split });
    return split;
  }

  /** Page-pt margin a tile must render beyond its own rectangle. */
  paddingPt(project: Project, preview: boolean): number {
    let pad = 0;
    for (const pass of this.passesFor(project)) {
      const style = pass.style;
      if (!preview) pad = Math.max(pad, effectPaddingPt(style.effects));
      else pad = Math.max(pad, shadowReachPt(style.effects.dropShadow));
      if (style.symbols.mode !== 'none') {
        const plan = this.symbolPlan(pass);
        const reach =
          plan.maxRadius * style.symbols.scale * (1 + style.symbols.scaleJitter) * 1.2 +
          shadowReachPt(style.symbols.shadow);
        pad = Math.max(pad, reach);
      }
    }
    // The feathered cut and the site shadow both reach past the boundary, and
    // both are cut per tile — without this margin a tiled export shows the
    // shadow restarting at every seam.
    const clip = this.clipSourceFor(project);
    if (clip) pad = Math.max(pad, clipPaddingPt(clip));
    return Math.min(MAX_PAD_PT, pad);
  }

  /**
   * The resolved site boundary for a project, memoised.
   *
   * `buildClipSource` scans all 48k document items and re-reads the boundary's
   * closure, and both `paddingPt` and `prepare` ask for it every frame — while
   * the answer only changes when the clip config or the boundary layer's
   * `fillOverride` does.
   */
  clipSourceFor(project: Project): ClipSource | null {
    const clip = project.clip;
    const layer = clip && clip.enabled ? resolveClipLayer(this.doc, clip) : null;
    const key = `${JSON.stringify(clip ?? null)}|${
      layer ? (styleFor(project, layer.id).fillOverride ?? '') : ''
    }`;
    if (this.clipMemo && this.clipMemo.key === key) return this.clipMemo.source;
    const source = buildClipSource(this.doc, project);
    this.clipMemo = { key, source };
    return source;
  }

  private symbolPlan(pass: LayerPass): SymbolPlan {
    const symbols = pass.style.symbols;
    if (symbols.mode === 'none') return EMPTY_SYMBOL_PLAN;
    const key = `${pass.key}|${pass.rulesKey}|${JSON.stringify(symbols)}`;
    let plan = this.symbolPlanCache.get(key);
    if (!plan) {
      plan = planSymbols(pass.items, symbols);
      this.symbolPlanCache.set(key, plan);
    }
    return plan;
  }

  /** Closed flags at the 2 pt tolerance `fillOverride: 'closed'` uses. */
  private get looseClosedFlags(): Uint8Array {
    this.looseFlags ??= computeLooseClosedFlags(this.doc.items);
    return this.looseFlags;
  }

  async prepare(
    project: Project,
    scale: number,
    preview: boolean,
    allowStale = false,
  ): Promise<Prepared> {
    const layers: LayerPrep[] = [];
    const exactPending: Promise<unknown>[] = [];
    const clip = this.clipSourceFor(project);
    const clipConfig = clip ? (project.clip ?? null) : null;
    for (const pass of this.passesFor(project)) {
      const style = pass.style;
      const items = pass.items;
      const plan = this.symbolPlan(pass);
      if (items.length === 0 && plan.placements.length === 0) continue;

      let texture: ImageBitmap | null = null;
      if (style.fill.mode === 'texture') {
        const size = textureSizeFor(scale, style.fill.scale);
        const seed = passTextureSeed(pass.key);
        // While interacting, any already-generated resolution of this texture
        // will do — synthesising a new 2048² tile per zoom bucket takes
        // hundreds of ms. The exact size is requested in the background and the
        // caller repaints when `lastStaleAssets` resolves.
        const req = { kind: style.fill.textureId, seed, size };
        let base: ImageBitmap | null = null;
        if (preview || allowStale) {
          base = peekTexture(req);
          // "Not the exact request yet", not "not `size` px wide": a provider
          // is not obliged to return the size it was asked for (an imported
          // tile is stored at ≤1024 and only ever resampled), and asking about
          // the pixels made the repaint-when-ready handshake in `main.ts` loop
          // forever for such an asset. See `textureReady`.
          if (base && !textureReady(req)) exactPending.push(getTexture(req));
        }
        base ??= await getTexture(req);
        texture =
          style.fill.tint > 0
            ? await this.tint(
                base,
                `${req.kind}|${req.seed}`,
                style.fill.color,
                style.fill.tint,
                resolveTintMode(style.fill),
              )
            : base;
      }

      let sprites: readonly TreeSprite[] = [];
      if (plan.placements.length > 0) {
        const req = {
          set: style.symbols.spriteSet,
          seed: style.symbols.seed,
          size: spriteSizeFor(plan, style.symbols, scale),
          count: SPRITE_VARIANTS,
        };
        // Same substitution as textures: sprites are drawn scaled to the
        // canopy radius, so a neighbouring resolution is fine for one frame.
        let ready: readonly TreeSprite[] | null = null;
        if (preview || allowStale) {
          ready = peekTreeSprites(req);
          // Same termination rule as the texture above.
          if (ready && !treeSpritesReady(req)) exactPending.push(getTreeSprites(req));
        }
        sprites = ready ?? (await getTreeSprites(req));
      }

      layers.push({
        layerId: pass.layerId,
        ruleId: pass.ruleId,
        key: pass.key,
        rulesKey: pass.rulesKey,
        style,
        items,
        texture,
        tilePt: TEXTURE_TILE_PT * Math.max(0.05, style.fill.scale),
        symbols: plan,
        sprites,
        seed: hashString(pass.key),
        clipped:
          clipConfig !== null &&
          clipTargetsPass(clipConfig, {
            layerId: pass.layerId,
            layerName: this.doc.layerById.get(pass.layerId)?.name ?? '',
            ruleId: pass.ruleId,
            style,
            items,
          }),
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

    const stale = exactPending.length > 0;
    if (!preview) {
      this.lastStaleAssets = stale
        ? Promise.all(exactPending).then(() => undefined, () => undefined)
        : null;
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
      stale,
      clip,
    };
  }

  private tint(
    base: ImageBitmap,
    identity: string,
    color: string,
    amount: number,
    mode: TintMode,
  ): Promise<ImageBitmap> {
    // `identity` (kind|seed) keeps two textures of equal size and tint apart.
    const key = `${identity}|${base.width}x${base.height}|${color}|${amount}|${mode}`;
    let entry = this.tintCache.get(key);
    if (!entry) {
      // The two modes live in `./assets` next to the texture cache they feed:
      // `'palette'` re-tints every texel the way the procedural recipes re-tint
      // their palette (so a white tint lightens), `'hue'` is the original
      // luminance-preserving composite.
      entry = tintTexture(base, color, amount, mode);
      this.tintCache.set(key, entry, base.width * base.height * 4);
    }
    return entry;
  }

  /**
   * Mark the start / end of a render or export that will hold on to bitmaps
   * from {@link tint}. Closing an `ImageBitmap` that a `Prepared` still points
   * at would throw mid-frame, so evictions queue up until the last job ends.
   */
  beginJob(): void {
    this.jobs++;
  }

  endJob(): void {
    this.jobs = Math.max(0, this.jobs - 1);
    if (this.jobs === 0) this.flushClose();
  }

  private closeWhenIdle(entry: Promise<ImageBitmap>): void {
    this.pendingClose.push(entry);
    if (this.jobs === 0) this.flushClose();
  }

  private flushClose(): void {
    if (this.pendingClose.length === 0) return;
    const queued = this.pendingClose;
    this.pendingClose = [];
    for (const entry of queued) {
      void entry.then(
        (bitmap) => bitmap.close(),
        () => undefined,
      );
    }
  }

  /**
   * Draw the whole scene into one canvas. Synchronous — all assets are ready.
   *
   * `useCache` lets buffered layers be served from / stored into the per-layer
   * raster cache. Only the interactive single-canvas path opts in; export
   * tiles are one-shot and would just churn the cache.
   */
  renderTileInto(
    canvas: AnyCanvas,
    project: Project,
    prepared: Prepared,
    geom: TileGeom,
    signal?: AbortSignal,
    useCache = false,
    flags: TilePaintFlags = {},
  ): void {
    const profile: RenderProfile = {
      prepareMs: 0,
      backgroundMs: 0,
      layers: [],
      overlayMs: 0,
      postMs: 0,
      totalMs: 0,
    };
    const tStart = now();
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
    if (!flags.transparent) {
      paintBackground(
        ctx,
        project.background,
        this.doc.pageSize,
        prepared.background,
        geom.width,
        geom.height,
      );
    }
    // The site shadow sits between the paper and the first layer: it is cast by
    // the *mask*, so it has to be down before anything the mask clips. The
    // layered-PDF export renders each layer transparently and would otherwise
    // stamp a copy of it under every one — it picks the shadow up from the
    // background raster instead, which is a full opaque render.
    if (prepared.clip?.shadow && !flags.transparent) {
      paintSiteShadow(ctx, prepared.clip, geom, { pool: this.pool, blur: this.blur });
    }
    if (this.profileSync) flushCtx(ctx);
    profile.backgroundMs = now() - tStart;

    // One mask per tile, shared by every clipped pass. Built lazily: a project
    // may carry a clip that targets nothing currently visible.
    let clipMask: AnyCanvas | null = null;
    const maskFor = (): AnyCanvas | null => {
      if (!prepared.clip) return null;
      clipMask ??= this.clipMaskFor(prepared.clip, geom);
      return clipMask;
    };

    for (const prep of prepared.layers) {
      throwIfAborted(signal);
      const style = prep.style;
      const clipped = prep.clipped && prepared.clip !== null;
      const buffered = clipped || hasEffects(style.effects, prepared.preview) || style.opacity < 1;
      const entry = { layerId: prep.key, buffered, paintMs: 0, effectsMs: 0, compositeMs: 0 };
      profile.layers.push(entry);
      const t0 = now();

      // Everything the finished raster depends on. `style` covers the texture,
      // sprites and symbol plan (all derived from it + scale); `seed` is fixed
      // per layer; the geometry fields pin the view and the tile origin.
      const cacheKey =
        `${prep.key}|${prep.rulesKey}|${JSON.stringify(style)}|${geom.scale}|${geom.width}x${geom.height}|` +
        `${geom.viewportX},${geom.viewportY}|${geom.originX},${geom.originY}|${prepared.preview ? 1 : 0}|` +
        `${prep.texture ? prep.texture.width : 0}|${prep.sprites[0] ? prep.sprites[0].canopy.width : 0}|` +
        // The mask is baked into the stored raster, so its shape is part of the
        // key — otherwise moving the boundary would leave every layer clipped to
        // where it used to be.
        `${clipped && prepared.clip ? prepared.clip.key : ''}`;
      const caching = useCache && this.layerCache;

      if (!buffered) {
        // An unbuffered pass may be cached too, but only when every mark it
        // makes composites `source-over`: `over` is associative, so painting
        // the pass onto transparency and then compositing that is exactly
        // painting it onto the tile. Any other blend is defined against
        // whatever is already underneath, and an empty buffer is not that.
        //
        // Worth it only for the passes that are actually expensive, and the
        // decision has to be the same on every frame — see
        // {@link DIRECT_CACHE_MIN_WORK}.
        //
        // Note what this does *not* consult: `caching`. A promoted pass paints
        // into a buffer whether or not the result will be kept, so an export
        // tile and an interactive frame put the same bits on the page. Gate it
        // on the cache instead and the two paths round differently — the
        // engine test's per-layer tiling check sees `plastnice1m` shift by a
        // mean of 0.06/255 across the whole layer, which is invisible and
        // still a real inconsistency. The cache only decides whether the
        // buffer is *retained*.
        const promote = paintsSourceOver(style) && this.directWorkFor(prep) >= DIRECT_CACHE_MIN_WORK;
        if (!promote) {
          setPageTransform(ctx, geom);
          this.paintLayer(ctx, prep, geom, prepared.preview);
          if (this.profileSync) flushCtx(ctx);
          entry.paintMs = now() - t0;
          // A style edit can take a pass under the threshold (hide its text,
          // turn its symbols off); it should not keep a full-viewport buffer.
          // Only the caching caller may evict — an export tile passes through
          // here too, and it has no business touching the interactive cache.
          if (caching) this.dropRaster(prep.key);
          continue;
        }

        const hit = caching ? this.takeRaster(prep.key) : undefined;
        const fresh = !hit || hit.key !== cacheKey;
        let raster: AnyCanvas;
        if (!fresh) {
          raster = (hit as { canvas: AnyCanvas }).canvas;
        } else {
          raster = this.pool.acquire(geom.width, geom.height);
          const rctx = get2d(raster);
          resetCtx(rctx);
          rctx.lineJoin = 'round';
          rctx.lineCap = 'round';
          setPageTransform(rctx, geom);
          this.paintLayer(rctx, prep, geom, prepared.preview);
          resetCtx(rctx);
          if (this.profileSync) flushCtx(rctx);
        }
        entry.paintMs = now() - t0;
        const tDraw = now();
        resetCtx(ctx);
        ctx.drawImage(raster, 0, 0);
        if (this.profileSync) flushCtx(ctx);
        entry.compositeMs = now() - tDraw;
        if (fresh) {
          // `storeRaster` keeps the canvas or releases it if the budget is
          // full; either way the pass keeps buffering next frame, because the
          // decision does not depend on whether the store succeeded.
          if (caching) this.storeRaster(prep.key, cacheKey, raster, geom.width * geom.height * 4);
          else this.pool.release(raster);
        }
        continue;
      }

      const cached = caching ? this.takeRaster(prep.key) : undefined;
      let composited: AnyCanvas;
      let buffer: AnyCanvas | null = null;
      let t2: number;
      if (cached && cached.key === cacheKey) {
        composited = cached.canvas;
        t2 = now();
      } else {
        buffer = this.pool.acquire(geom.width, geom.height);
        const bctx = get2d(buffer);
        resetCtx(bctx);
        bctx.lineJoin = 'round';
        bctx.lineCap = 'round';
        setPageTransform(bctx, geom);
        this.paintLayer(bctx, prep, geom, prepared.preview);
        resetCtx(bctx);
        if (this.profileSync) flushCtx(bctx);
        const t1 = now();
        entry.paintMs = t1 - t0;

        composited = applyEffects(buffer, style.effects, effectCtx, prep.seed);
        // After the effects, not before: a drop shadow or a feather is part of
        // this pass's silhouette and has to stop at the boundary too.
        if (clipped) {
          const mask = maskFor();
          if (mask) {
            const cctx = get2d(composited);
            resetCtx(cctx);
            cctx.globalCompositeOperation = 'destination-in';
            cctx.drawImage(mask, 0, 0);
            resetCtx(cctx);
          }
        }
        if (this.profileSync) flushCtx(get2d(composited));
        t2 = now();
        entry.effectsMs = t2 - t1;
      }

      resetCtx(ctx);
      ctx.globalAlpha = Math.max(0, Math.min(1, style.opacity));
      ctx.globalCompositeOperation = layerBlend(style);
      ctx.drawImage(composited, 0, 0);
      resetCtx(ctx);
      if (this.profileSync) flushCtx(ctx);
      entry.compositeMs = now() - t2;

      if (buffer) {
        if (composited !== buffer) this.pool.release(buffer);
        if (caching) this.storeRaster(prep.key, cacheKey, composited, geom.width * geom.height * 4);
        else this.pool.release(composited);
      }
    }

    const tOverlay = now();
    setPageTransform(ctx, geom);
    if (!flags.skipOverlay) {
      paintGlobalOverlay(ctx, project.background, this.doc.pageSize, geom.scale);
    }
    resetCtx(ctx);
    if (this.profileSync) flushCtx(ctx);
    const tPost = now();
    profile.overlayMs = tPost - tOverlay;

    applyPost(ctx, project.post, geom.width, geom.height, {
      x: geom.contentX ?? 0,
      y: geom.contentY ?? 0,
      width: geom.contentW ?? geom.width,
      height: geom.contentH ?? geom.height,
    });
    resetCtx(ctx);
    profile.postMs = now() - tPost;

    // Annotations are the last pass, *after* the grade: the north arrow, the
    // scale bar and the legend are page furniture printed on top of the render,
    // not part of the image being graded. They draw in page pt from `geom`, so
    // an export tile lands them exactly where an untiled render does.
    if (!flags.skipAnnotations) {
      drawAnnotations(ctx, annotationShapes(this.doc, project), {
        scale: geom.scale,
        viewportX: geom.viewportX,
        viewportY: geom.viewportY,
        originX: geom.originX,
        originY: geom.originY,
        assets: swatchAssetsFromPasses(prepared.layers),
      });
      resetCtx(ctx);
    }
    profile.totalMs = now() - tStart;
    this.lastProfile = profile;
  }

  /**
   * How much a pass costs to paint directly, in the path-word currency
   * {@link DIRECT_CACHE_MIN_WORK} is expressed in.
   *
   * The geometry half is memoised on `rulesKey`, because that — and only that
   * — is what changes a pass's item list. Style edits change the *other* two
   * terms, which are already O(1) reads off the symbol plan and the census.
   */
  private directWorkFor(prep: LayerPrep): number {
    let entry = this.geometryWork.get(prep.key);
    if (!entry || entry.key !== prep.rulesKey) {
      let words = 0;
      let texts = 0;
      for (const item of prep.items) {
        if (item.kind === 'text') texts++;
        else words += item.path.length;
      }
      entry = { key: prep.rulesKey, words, texts };
      this.geometryWork.set(prep.key, entry);
    }
    const text = prep.style.text;
    const drawsText = text.visible && text.opacity > 0;
    return (
      entry.words +
      (drawsText ? entry.texts * TEXT_WORK : 0) +
      prep.symbols.placements.length * SPRITE_WORK
    );
  }

  /** Release one pass's cached raster, if it has one. */
  private dropRaster(passKey: string): void {
    const previous = this.rasterCache.get(passKey);
    if (!previous) return;
    this.rasterCache.delete(passKey);
    this.rasterCacheBytes -= previous.bytes;
    this.pool.release(previous.canvas);
  }

  /**
   * Keep `canvas` as the cached raster for one pass, evicting least-recently-used
   * entries to make room; release it if it cannot fit even so.
   *
   * The eviction matters more than the budget. Without it an over-budget stage
   * simply refused every store once full, which is not a cache miss spread
   * around — it is always the *same* tail-of-paint-order passes (Moody: the
   * linework and all 144 text labels) starved forever, with nothing in the
   * profile naming them. LRU turns that into an ordinary rotating miss.
   */
  private storeRaster(passKey: string, key: string, canvas: AnyCanvas, bytes: number): void {
    this.dropRaster(passKey);
    if (!this.layerCache || bytes > LAYER_CACHE_BYTES) {
      this.pool.release(canvas);
      return;
    }
    while (this.rasterCacheBytes + bytes > LAYER_CACHE_BYTES) {
      let oldestKey: string | null = null;
      let oldestUsed = Infinity;
      for (const [k, entry] of this.rasterCache) {
        if (entry.used < oldestUsed) {
          oldestUsed = entry.used;
          oldestKey = k;
        }
      }
      if (oldestKey === null) break;
      this.dropRaster(oldestKey);
    }
    if (this.rasterCacheBytes + bytes > LAYER_CACHE_BYTES) {
      this.pool.release(canvas);
      return;
    }
    this.rasterCache.set(passKey, { key, canvas, bytes, used: ++this.rasterCacheClock });
    this.rasterCacheBytes += bytes;
  }

  /** A cached raster for one pass, stamped as just used. */
  private takeRaster(passKey: string): { key: string; canvas: AnyCanvas } | undefined {
    const entry = this.rasterCache.get(passKey);
    if (entry) entry.used = ++this.rasterCacheClock;
    return entry;
  }

  /**
   * The clip mask cut for one tile geometry.
   *
   * A single slot rather than a map: every clipped pass in a frame wants the
   * same mask, and the moment the geometry changes (next export tile, a pan, a
   * zoom) the old one is dead. The canvas is a pool loan held across frames, so
   * it is released here rather than by the caller.
   */
  private clipMaskFor(source: ClipSource, geom: TileGeom): AnyCanvas {
    const key = clipMaskKey(source, geom);
    const held = this.clipMaskEntry;
    if (held && held.key === key) return held.canvas;
    if (held) this.pool.release(held.canvas);
    const canvas = rasterizeClipMask(source, geom, { pool: this.pool, blur: this.blur });
    this.clipMaskEntry = { key, canvas };
    return canvas;
  }

  /**
   * The paint steps for a `fill.mode: 'pattern'` hatch: an optional solid wash,
   * then one page-anchored `CanvasPattern` per line family.
   *
   * Two patterns rather than one two-family tile on purpose — see the header of
   * `src/assets/patterns.ts`. The pattern matrix carries the angle, which is
   * what keeps an arbitrary hatch angle seamless *and* pinned to page
   * coordinates, so it neither swims under a zoom nor re-phases across an export
   * tile boundary.
   */
  private hatchPaint(ctx: Ctx2D, style: LayerStyle, scale: number): FillPaintStep[] {
    const pattern = resolvePattern(style.fill);
    const steps: FillPaintStep[] = [];
    if (pattern.background && pattern.backgroundOpacity > 0) {
      steps.push({
        paint: rgba(pattern.background, 1),
        alpha: Math.min(1, pattern.backgroundOpacity),
      });
    }
    for (const tile of hatchTiles(pattern, style.fill.color, style.fill.scale, style.fill.rotation)) {
      const paint = this.hatchPattern(ctx, tile, scale);
      if (paint) steps.push({ paint, alpha: 1 });
    }
    return steps;
  }

  /** One hatch tile, rasterised at the output resolution and cached. */
  private hatchPattern(ctx: Ctx2D, tile: HatchTile, scale: number): CanvasPattern | null {
    const smallest = Math.max(0.01, Math.min(tile.widthPt, tile.heightPt));
    const largest = Math.max(0.01, Math.max(tile.widthPt, tile.heightPt));
    // Keep the tile inside sane pixel bounds: a 0.4 pt pitch at 96 dpi would be
    // one pixel across, a 60 pt brick course at 200 dpi over 300.
    let k = scale;
    if (smallest * k < MIN_HATCH_TILE_PX) k = MIN_HATCH_TILE_PX / smallest;
    if (largest * k > MAX_HATCH_TILE_PX) k = MAX_HATCH_TILE_PX / largest;
    const w = Math.max(1, Math.round(tile.widthPt * k));
    const h = Math.max(1, Math.round(tile.heightPt * k));

    const key = `${tile.key}|${w}x${h}`;
    let canvas = this.hatchCache.get(key);
    if (!canvas) {
      canvas = createCanvas(w, h);
      const tctx = get2d(canvas);
      resetCtx(tctx);
      tctx.clearRect(0, 0, w, h);
      // Page points in, device pixels out — `draw()` never sees a resolution.
      tctx.setTransform(w / tile.widthPt, 0, 0, h / tile.heightPt, 0, 0);
      tctx.lineJoin = 'miter';
      tile.draw(tctx, Math.min(w / tile.widthPt, h / tile.heightPt));
      resetCtx(tctx);
      this.hatchCache.set(key, canvas, 1);
    }

    const paint = ctx.createPattern(canvas, 'repeat');
    if (!paint) return null;
    // Same anchoring as a texture: tile space → page points, so the hatch is
    // pinned to the page origin rather than to the tile or the viewport.
    paint.setTransform(
      new DOMMatrix().rotate(tile.angle).scale(tile.widthPt / w, tile.heightPt / h),
    );
    return paint;
  }

  /** Batched geometry for a layer, rebuilt only when its inputs change. */
  private batchesFor(prep: LayerPrep, scale: number, usePattern: boolean): LayerBatches {
    const style = prep.style;
    // The hairline (1/scale) only reaches the batches through stroke widths.
    const hairlineKey = style.stroke.enabled ? scale : 0;
    const override = resolveFillOverride(style);
    // `rulesKey` is what tells this cache that the pass's *items* changed —
    // a re-matched rule keeps its id, so `prep.key` alone would go stale.
    const key =
      `${prep.rulesKey}|${JSON.stringify(style.fill)}|${JSON.stringify(style.stroke)}|` +
      `${JSON.stringify(style.symbols)}|${override}|${hairlineKey}|${usePattern ? 1 : 0}`;
    const cached = this.batchCache.get(prep.key);
    if (cached && cached.key === key) return cached.built;
    const built = buildLayerBatches(prep.items, style, {
      scale,
      skip: prep.symbols.skip,
      closedFlags: this.closedFlags,
      // Only built when a style actually asks for it.
      looseClosedFlags: override === 'closed' ? this.looseClosedFlags : undefined,
      usePattern,
    });
    this.batchCache.set(prep.key, { key, built });
    return built;
  }

  private paintLayer(ctx: Ctx2D, prep: LayerPrep, geom: TileGeom, preview = false): void {
    const style = prep.style;

    let pattern: CanvasPattern | null = null;
    let fillPaint: FillPaintStep[] | null = null;
    if (style.fill.mode === 'texture' && prep.texture) {
      pattern = ctx.createPattern(prep.texture, 'repeat');
      if (pattern) {
        // The pattern matrix maps texel space onto *page points*, so the tile
        // is anchored to the page and never shifts between render tiles.
        const k = prep.tilePt / prep.texture.width;
        pattern.setTransform(new DOMMatrix().rotate(style.fill.rotation).scale(k));
      }
    } else if (style.fill.mode === 'pattern') {
      fillPaint = this.hatchPaint(ctx, style, geom.scale);
    }

    if (prep.items.length > 0) {
      const built = this.batchesFor(prep, geom.scale, pattern != null);
      paintLayerBatches(ctx, built, style, {
        scale: geom.scale,
        fillPattern: pattern,
        fillPaint,
      });
    }

    // `floors` paints even with no sprites ready yet, so a forest layer never
    // flashes the bare ground it replaced.
    if (prep.symbols.placements.length > 0 || prep.symbols.floors.length > 0) {
      setPageTransform(ctx, geom);
      drawSymbols(ctx, prep.symbols, style.symbols, prep.sprites, {
        drawShadows: true,
        // Only a full-quality pass pre-warms the sprite resampling — see
        // `warmSpriteResampling`. This is the pass that ends up in a file.
        warm: !preview,
      });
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
      flags?: TilePaintFlags;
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
          contentX: tile.pad,
          contentY: tile.pad,
          contentW: tile.w,
          contentH: tile.h,
        },
        opts.signal,
        false,
        opts.flags ?? {},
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

/** Force pending 2D work to complete (profiling only). */
function flushCtx(ctx: Ctx2D): void {
  ctx.getImageData(0, 0, 1, 1);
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
