/**
 * TEMPORARY plain-vector preview.
 *
 * This exists only so the app shows something (and so extraction can be
 * eyeballed) before `src/engine/renderer.ts` lands. It draws every `PlanItem`
 * with its *source* PDF colours — no styling, no textures, no effects.
 *
 * The integrator deletes this file once the real renderer is wired in.
 */

import { buildPath2D } from './core/path';
import type { PlanDocument, PlanItem } from './types';

export interface DevPreviewOptions {
  /** Output px per page pt. */
  scale: number;
  /** CSS colour behind the drawing. */
  background: string;
  /** Layer ids to skip. */
  hidden?: ReadonlySet<string>;
  /** Draw a magenta ring around every detected circle. */
  showCircles?: boolean;
}

export function drawDevPreview(
  canvas: HTMLCanvasElement,
  doc: PlanDocument,
  opts: DevPreviewOptions,
): number {
  const t0 = performance.now();
  const { scale, background } = opts;
  canvas.width = Math.round(doc.pageSize.width * scale);
  canvas.height = Math.round(doc.pageSize.height * scale);

  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D context unavailable');

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const hairline = 0.75 / scale;
  const hidden = opts.hidden;

  for (const item of doc.items) {
    if (hidden?.has(item.layerId)) continue;
    if (item.kind === 'text' || item.kind === 'image') continue;
    if (item.path.length === 0) continue;
    drawItem(ctx, item, hairline);
  }

  if (opts.showCircles) {
    ctx.strokeStyle = '#ff00ff';
    ctx.lineWidth = Math.max(hairline, 1 / scale);
    ctx.globalAlpha = 1;
    for (const item of doc.items) {
      if (!item.circle) continue;
      if (hidden?.has(item.layerId)) continue;
      ctx.beginPath();
      ctx.ellipse(item.circle.cx, item.circle.cy, item.circle.rx, item.circle.ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return performance.now() - t0;
}

function drawItem(ctx: CanvasRenderingContext2D, item: PlanItem, hairline: number): void {
  const path = buildPath2D(item.path);
  if (item.kind !== 'stroke' && item.fillColor) {
    ctx.globalAlpha = item.fillAlpha;
    ctx.fillStyle = item.fillColor;
    ctx.fill(path, item.fillRule);
  }
  if (item.kind !== 'fill' && item.strokeColor) {
    ctx.globalAlpha = item.strokeAlpha;
    ctx.strokeStyle = item.strokeColor;
    ctx.lineWidth = Math.max(item.lineWidth, hairline);
    if (item.dash.length) {
      ctx.setLineDash(item.dash);
      ctx.lineDashOffset = item.dashPhase;
    } else {
      ctx.setLineDash([]);
    }
    ctx.stroke(path);
  }
  ctx.globalAlpha = 1;
}
