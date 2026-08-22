/**
 * Clip to a site boundary.
 *
 * A presentation plan is a *plate*: the ground texture, the forest scatter and
 * the hatches belong inside the property line and nowhere else. The CAD file
 * does not know that — it is one sheet of vectors, and a meadow fill or a
 * scattered canopy happily runs a hundred points past the boundary. This module
 * turns the boundary layer into a mask and hands it to the renderer, which
 * `destination-in`s it onto the composite of every pass the user selected.
 *
 * Three things it has to get right:
 *
 *  1. **The boundary is usually stroke-only.** The sample's `območje` is a
 *     single closed polyline the PDF only strokes, so reading it as "what the
 *     PDF filled" finds nothing. {@link buildClipSource} therefore reads it with
 *     {@link FillOverride} semantics and *widens* the reading — `'closed'`, then
 *     `'all'` — until something encloses an area. A clip that silently masks
 *     everything away is the worst possible failure here.
 *  2. **The mask is per output geometry, not per style.** It depends on the
 *     tile's scale, viewport and origin and on nothing else, so one raster
 *     serves every clipped pass in the frame — and the renderer caches it across
 *     frames the same way it caches layer rasters.
 *  3. **The site shadow is a page-level element.** It is cast by the *mask*, not
 *     by a layer, and painted once directly over the paper. A `dropShadow` on
 *     the boundary layer cannot do this job: it is clipped away by its own mask,
 *     and it only ever sat under the boundary layer rather than under the whole
 *     stack.
 */

import { buildPath2D } from '../core/path';
import {
  itemAcceptsFill,
  layerRules,
  matchesRule,
  resolveClipFillOverride,
  resolveClipLayer,
  styleFor,
} from '../core/project';
import type { FillOverride, PlanDocument, PlanItem, Project, ShadowStyle } from '../types';
import { MIN_SIGMA, type BlurBackend } from './blur';
import { type AnyCanvas, type Ctx2D, CanvasPool, get2d, resetCtx } from './canvas';
import { rgba } from './color';

/** Widening order for reading the boundary's own paths. */
const OVERRIDE_LADDER: readonly FillOverride[] = ['source', 'closed', 'all'];

/**
 * A resolved boundary, ready to rasterise.
 *
 * The `Path2D` is in **page points** (`PlanItem.path` already is), so it is
 * drawn under the renderer's own page transform and needs no geometry of its
 * own. `key` is the identity of everything that changes the mask *shape*; the
 * renderer appends the tile geometry to it to key the raster.
 */
export interface ClipSource {
  path: Path2D;
  /** Number of source paths the boundary was built from — 0 never happens (null instead). */
  paths: number;
  mode: 'inside' | 'outside';
  /** Soft edge, page pt. */
  featherPt: number;
  /** The site shadow, or `null` when it is off. */
  shadow: ShadowStyle | null;
  /** Identity of the mask shape (layer, rule, override, mode, feather). */
  key: string;
}

/**
 * Resolve `project.clip` against `doc`.
 *
 * Returns `null` — meaning "render the whole sheet" — when the clip is off, when
 * its layer is missing from this document, or when the layer holds nothing that
 * encloses an area even at the widest reading. Every one of those is a state a
 * user can reach by loading a different PDF, so none of them may black the page
 * out.
 */
export function buildClipSource(doc: PlanDocument, project: Project): ClipSource | null {
  const clip = project.clip;
  if (!clip || !clip.enabled) return null;

  const layer = resolveClipLayer(doc, clip);
  if (!layer) return null;

  let items = doc.items.filter((item) => item.layerId === layer.id && item.path.length > 0);
  if (clip.ruleId) {
    // One sub-rule's items only: a layer that carries both the site outline and
    // something else can still be used as the boundary.
    const rule = layerRules(styleFor(project, layer.id)).find((r) => r.id === clip.ruleId);
    if (rule) items = items.filter((item) => matchesRule(item, rule.match));
  }
  if (items.length === 0) return null;

  const wanted = resolveClipFillOverride(clip);
  // Start at the requested reading and widen. A site boundary that the CAD
  // operator left a 2 pt gap in, or drew as an open polyline, still has to
  // produce a plate rather than an empty page.
  const ladder = [wanted, ...OVERRIDE_LADDER.filter((o) => o !== wanted)];
  let chosen: FillOverride = wanted;
  let picked: PlanItem[] = [];
  for (const override of ladder) {
    const hit = items.filter((item) => itemAcceptsFill(item, override));
    if (hit.length > 0) {
      chosen = override;
      picked = hit;
      break;
    }
  }
  if (picked.length === 0) return null;

  const path = new Path2D();
  for (const item of picked) buildPath2D(item.path, path);

  const featherPt = Math.max(0, clip.feather || 0);
  const shadow =
    clip.shadow && clip.shadow.enabled && clip.shadow.opacity > 0 ? clip.shadow : null;

  return {
    path,
    paths: picked.length,
    mode: clip.mode === 'outside' ? 'outside' : 'inside',
    featherPt,
    shadow,
    key:
      `${layer.id}|${clip.ruleId ?? ''}|${chosen}|${clip.mode}|${featherPt}|` +
      `${picked.length}|${styleKeyFor(project, layer.id)}`,
  };
}

/**
 * The part of the boundary layer's style that can change the mask.
 *
 * Only `fillOverride` does — the clip reads geometry, not paint — but the layer
 * style is where a user would change it, so it belongs in the identity.
 */
function styleKeyFor(project: Project, layerId: string): string {
  return styleFor(project, layerId).fillOverride ?? 'source';
}

/** Page-pt margin the clip reaches beyond the boundary itself. */
export function clipPaddingPt(source: ClipSource): number {
  let pad = source.featherPt * 3;
  const shadow = source.shadow;
  if (shadow) {
    pad = Math.max(
      pad,
      shadow.blur * 3 + Math.max(Math.abs(shadow.offsetX), Math.abs(shadow.offsetY)),
    );
  }
  return pad;
}

/** Where and how big the mask has to be — the renderer's `TileGeom`, narrowed. */
export interface ClipGeom {
  scale: number;
  viewportX: number;
  viewportY: number;
  originX: number;
  originY: number;
  width: number;
  height: number;
}

/** Cache identity of a rasterised mask: the shape plus the tile it was cut for. */
export function clipMaskKey(source: ClipSource, geom: ClipGeom): string {
  return (
    `${source.key}|${geom.scale}|${geom.width}x${geom.height}|` +
    `${geom.viewportX},${geom.viewportY}|${geom.originX},${geom.originY}`
  );
}

export interface ClipRasterContext {
  pool: CanvasPool;
  blur: BlurBackend;
}

/**
 * Rasterise the mask: white where paint survives, transparent where it does not.
 *
 * `'outside'` inverts by filling the tile and punching the boundary out, so the
 * caller's `destination-in` works identically for both modes.
 *
 * The returned canvas comes from `pool` and belongs to the caller — it is what
 * the renderer holds in its one-entry mask cache and releases on eviction.
 */
export function rasterizeClipMask(
  source: ClipSource,
  geom: ClipGeom,
  { pool, blur }: ClipRasterContext,
): AnyCanvas {
  const { width: w, height: h } = geom;
  const outside = source.mode === 'outside';
  const raw = pool.acquire(w, h);
  const ctx = get2d(raw);
  resetCtx(ctx);
  ctx.clearRect(0, 0, w, h);
  // `'outside'`: start opaque and punch the site out, so the caller's
  // `destination-in` is the same operation for both modes.
  if (outside) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
  }
  setPageTransform(ctx, geom);
  ctx.globalCompositeOperation = outside ? 'destination-out' : 'source-over';
  ctx.fillStyle = '#ffffff';
  ctx.fill(source.path, 'nonzero');
  resetCtx(ctx);

  const sigma = source.featherPt * geom.scale;
  if (sigma < MIN_SIGMA) return raw;

  // Feathering a mask is a blur of the mask itself: the cut goes from a hard
  // edge to a ramp, which is what stops a clipped ground texture from ending in
  // a stair-stepped line against the paper.
  const soft = pool.acquire(w, h);
  blur.blurInto(get2d(soft), raw, w, h, sigma);
  pool.release(raw);
  return soft;
}

/**
 * Paint the soft site shadow under everything.
 *
 * Takes the *unfeathered-in-spirit* mask the frame already has: offsetting and
 * blurring the same silhouette is exactly what `effects.ts#withDropShadow` does
 * for a layer, only here the silhouette is the site plate and the result lands
 * straight on the paper before the first layer paints.
 *
 * A `'outside'` clip has no plate to cast a shadow, so nothing is painted.
 */
export function paintSiteShadow(
  target: Ctx2D,
  source: ClipSource,
  geom: ClipGeom,
  { pool, blur }: ClipRasterContext,
): void {
  const shadow = source.shadow;
  if (!shadow || source.mode === 'outside') return;

  const { width: w, height: h } = geom;
  const sigma = Math.max(shadow.blur * geom.scale, MIN_SIGMA);
  const dx = shadow.offsetX * geom.scale;
  const dy = shadow.offsetY * geom.scale;

  const silhouette = pool.acquire(w, h);
  const sctx = get2d(silhouette);
  resetCtx(sctx);
  sctx.clearRect(0, 0, w, h);
  sctx.translate(dx, dy);
  setPageTransform(sctx, geom, true);
  sctx.fillStyle = '#ffffff';
  sctx.fill(source.path, 'nonzero');
  resetCtx(sctx);

  const blurred = pool.acquire(w, h);
  const bctx = get2d(blurred);
  blur.blurInto(bctx, silhouette, w, h, sigma);
  resetCtx(bctx);
  bctx.globalCompositeOperation = 'source-in';
  bctx.fillStyle = rgba(shadow.color, Math.min(1, shadow.opacity));
  bctx.fillRect(0, 0, w, h);
  resetCtx(bctx);

  resetCtx(target);
  target.drawImage(blurred, 0, 0);
  resetCtx(target);

  pool.release(silhouette);
  pool.release(blurred);
}

/**
 * The renderer's page transform, duplicated here so the mask is cut in exactly
 * the same space as the layers it masks. `keep` composes onto the current
 * transform instead of replacing it (used for the shadow's device-space offset).
 */
function setPageTransform(ctx: Ctx2D, g: ClipGeom, keep = false): void {
  const m: [number, number, number, number, number, number] = [
    g.scale,
    0,
    0,
    g.scale,
    -g.viewportX * g.scale - g.originX,
    -g.viewportY * g.scale - g.originY,
  ];
  if (keep) ctx.transform(...m);
  else ctx.setTransform(...m);
}
