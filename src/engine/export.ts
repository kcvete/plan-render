/**
 * PNG export.
 *
 * Small outputs go through one canvas and `toBlob()`. Anything past `maxTile`
 * is rendered as full-width **bands** of column tiles, copied into a single row
 * buffer, and pushed straight into the streaming encoder in `png.ts` — so a
 * 9361 × 6622 export (200 dpi of the sample page) peaks at a few tens of MB
 * instead of demanding a 248 MB canvas the browser will refuse.
 *
 * Tiles are rendered with the padding margin the project's effects need and the
 * margin is cropped off on copy-out, which is what makes the bands stitch
 * invisibly.
 */

import type { PlanDocument, Project, RenderOptions } from '../types';
import {
  CanvasPool,
  canvasFits,
  canvasToBlob,
  createCanvas,
  get2d,
  resetCtx,
  throwIfAborted,
  yieldToEventLoop,
} from './canvas';
import { encodePngStreaming, supportsStreamingPng } from './png';
import { DEFAULT_MAX_TILE, type PlanRenderer, sharedRenderer } from './renderer';
import { bandBudgetPx, planBands } from './tiles';

export async function exportPngWith(
  renderer: PlanRenderer,
  project: Project,
  options: RenderOptions & { filename?: string },
): Promise<Blob> {
  // An export holds one `Prepared` — and the texture bitmaps inside it — for
  // its whole (tens of seconds) run. Registering it as a job keeps the
  // renderer's cache eviction from closing those bitmaps underneath us.
  renderer.beginJob();
  try {
    return await exportPngInto(renderer, project, options);
  } finally {
    renderer.endJob();
  }
}

async function exportPngInto(
  renderer: PlanRenderer,
  project: Project,
  options: RenderOptions & { filename?: string },
): Promise<Blob> {
  const { width, height, scale, viewport } = renderer.outputSize(options);
  const maxTile = Math.max(256, options.maxTile ?? DEFAULT_MAX_TILE);
  const prepared = await renderer.prepare(project, scale, false);
  throwIfAborted(options.signal);

  /* ---- small enough for one canvas ---- */
  if (width <= maxTile && height <= maxTile && canvasFits(width, height)) {
    const canvas = createCanvas(width, height);
    renderer.renderTileInto(
      canvas,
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
    return await canvasToBlob(canvas);
  }

  /* ---- no CompressionStream: fall back to a stitched full canvas ---- */
  if (!supportsStreamingPng()) {
    const result = await renderer.render(project, { ...options, target: undefined });
    return await canvasToBlob(result.canvas);
  }

  /* ---- banded streaming ---- */
  const padPx = Math.ceil(prepared.padPt * scale);
  const plan = planBands(width, height, maxTile, padPx, bandBudgetPx(width, padPx));
  const stride = width * 4;
  const band = new Uint8ClampedArray(stride * plan.bandHeight);
  const pool = new CanvasPool();

  try {
    return await encodePngStreaming({
      width,
      height,
      bandHeight: plan.bandHeight,
      signal: options.signal,
      onProgress: options.onProgress,
      produce: async (bandIndex, _y, h) => {
        const spec = plan.bands[bandIndex];
        for (const tile of spec.tiles) {
          throwIfAborted(options.signal);
          const cw = tile.w + tile.pad * 2;
          const ch = tile.h + tile.pad * 2;
          const canvas = pool.acquire(cw, ch);
          // Claim the context *before* the renderer does: `getContext` options
          // only apply on first creation, and every export tile is read back.
          const ctx = get2d(canvas, { willReadFrequently: true });
          renderer.renderTileInto(
            canvas,
            project,
            prepared,
            {
              scale,
              viewportX: viewport.x,
              viewportY: viewport.y,
              originX: tile.ox - tile.pad,
              originY: tile.oy - tile.pad,
              width: cw,
              height: ch,
              contentX: tile.pad,
              contentY: tile.pad,
              contentW: tile.w,
              contentH: tile.h,
            },
            options.signal,
          );
          resetCtx(ctx);
          const image = ctx.getImageData(tile.pad, tile.pad, tile.w, tile.h);
          const rowBytes = tile.w * 4;
          for (let r = 0; r < h; r++) {
            band.set(
              image.data.subarray(r * rowBytes, (r + 1) * rowBytes),
              r * stride + tile.ox * 4,
            );
          }
          pool.release(canvas);
          // Keep the tab responsive — an export is many seconds of work.
          await yieldToEventLoop();
        }
        return band.subarray(0, stride * h);
      },
    });
  } finally {
    pool.dispose();
  }
}

/** `exportPng` as a `data:` URL — the shape `window.planRender.exportPng` wants. */
export async function exportPngDataUrl(
  doc: PlanDocument,
  project: Project,
  options: RenderOptions,
): Promise<string> {
  const blob = await exportPngWith(sharedRenderer(doc), project, options);
  return await blobToDataUrl(blob);
}

export async function blobToDataUrl(blob: Blob): Promise<string> {
  const buffer = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < buffer.length; i += CHUNK) {
    binary += String.fromCharCode(...buffer.subarray(i, i + CHUNK));
  }
  return `data:${blob.type || 'image/png'};base64,${btoa(binary)}`;
}
