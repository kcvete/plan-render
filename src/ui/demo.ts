/**
 * UI demo page — `/src/ui/demo.html` in `npm run dev`.
 *
 * This exists so the panel can be driven (and screenshotted) before
 * `src/engine/renderer.ts` lands. It loads the sample plan through
 * `src/core/loadPdf.ts` and paints a **deliberately crude** Canvas2D
 * approximation of the styling model: flat colours, texture base colours,
 * per-layer opacity, symbol circles. No textures, no blur, no shadows.
 *
 * It is NOT the renderer, and nothing outside `src/ui` should import it — the
 * integrator wires `createPanel` to the real engine instead.
 */

import { loadPlanDocument } from '../core/loadPdf';
import { buildPath2D } from '../core/path';
import { paintOrder, styleFor } from '../core/project';
import { configurePdfWorker, PDFJS_ASSETS } from '../core/pdfWorker';
import type { PlanDocument, PlanItem, Project } from '../types';
import { createPlanPanel } from './panel';
import { textureBaseColor } from './textureThumbs';
import type { RenderRequest } from './viewport';

const SAMPLE_URL = '/samples/tloris.pdf';

let doc: PlanDocument | null = null;
let byLayer = new Map<string, PlanItem[]>();
let project: Project | null = null;

const panel = createPlanPanel({
  onProjectChange(next) {
    project = next;
    panel.invalidate({ preview: false });
  },
  onPresetImport(next) {
    project = next;
  },
  onExport(dpi) {
    const canvas = panel.canvas;
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = `plan-${dpi}dpi-preview.png`;
    a.click();
    panel.setStatus(`(demo) exported the preview canvas, not ${dpi} dpi`);
  },
  async onOpenFile(file) {
    await open(await file.arrayBuffer());
  },
  onRender: paint,
});

panel.mount(document.body);

async function open(source: ArrayBuffer | string): Promise<void> {
  configurePdfWorker();
  const bytes = typeof source === 'string' ? await (await fetch(source)).arrayBuffer() : source;
  const loaded = await loadPlanDocument(bytes, PDFJS_ASSETS);
  doc = loaded.doc;
  byLayer = new Map();
  for (const item of doc.items) {
    const arr = byLayer.get(item.layerId);
    if (arr) arr.push(item);
    else byLayer.set(item.layerId, [item]);
  }
  panel.setDocument(doc);
  panel.applyPresetById('moody');
  panel.fit();
}

/* ------------------------------------------------------------------ */
/* Crude painter                                                       */
/* ------------------------------------------------------------------ */

function paint(req: RenderRequest): void {
  const ctx = req.canvas.getContext('2d');
  if (!ctx || !doc || !project) return;
  const t0 = performance.now();
  const s = req.dpi / 72;

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#101113';
  ctx.fillRect(0, 0, req.width, req.height);
  ctx.setTransform(s, 0, 0, s, -req.viewport.x * s, -req.viewport.y * s);

  const bg = project.background;
  ctx.fillStyle = bg.mode === 'texture' ? textureBaseColor(bg.textureId) : bg.color;
  ctx.fillRect(0, 0, doc.pageSize.width, doc.pageSize.height);

  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  const hairline = 0.75 / s;

  for (const layerId of paintOrder(doc, project)) {
    const style = styleFor(project, layerId);
    if (!style.visible || style.opacity === 0) continue;
    const items = byLayer.get(layerId);
    if (!items) continue;

    const trees = style.symbols.mode === 'trees';
    for (const item of items) {
      if (item.kind === 'text' || item.kind === 'image' || item.path.length === 0) continue;

      if (trees && item.circle && matchesSymbol(item, style)) {
        drawTree(ctx, item.circle.cx, item.circle.cy, item.circle.r * style.symbols.scale, style.opacity);
        continue;
      }

      const path = buildPath2D(item.path);
      const fillMode = style.fill.mode;
      const fillColor =
        fillMode === 'none'
          ? item.fillColor
          : fillMode === 'color'
            ? style.fill.color
            : textureBaseColor(style.fill.textureId);
      if (fillColor && (fillMode !== 'none' || item.kind !== 'stroke')) {
        ctx.globalAlpha = style.opacity * style.fill.opacity * (fillMode === 'none' ? item.fillAlpha : 1);
        ctx.fillStyle = fillColor;
        ctx.fill(path, item.fillRule);
      }
      if (style.stroke.enabled && item.kind !== 'fill' && (item.strokeColor || fillMode !== 'none')) {
        ctx.globalAlpha = style.opacity * style.stroke.opacity;
        ctx.strokeStyle = style.stroke.color === '#000000' && item.strokeColor
          ? item.strokeColor
          : style.stroke.color;
        const w = style.stroke.useSourceWidth ? item.lineWidth : style.stroke.width;
        ctx.lineWidth = Math.max(w, hairline);
        ctx.setLineDash(style.stroke.dash);
        ctx.stroke(path);
        ctx.setLineDash([]);
      }
    }
  }

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  panel.setStatus(`demo paint ${(performance.now() - t0).toFixed(0)} ms`);
  document.body.dataset.uiReady = 'true';
}

function matchesSymbol(item: PlanItem, style: { symbols: Project['styles'][string]['symbols'] }): boolean {
  const c = item.circle;
  if (!c) return false;
  const sym = style.symbols;
  if (c.r < sym.minRadius || c.r > sym.maxRadius) return false;
  if (sym.colorFilter) {
    const source = item.fillColor ?? item.strokeColor;
    if (!source || !sym.colorFilter.includes(source)) return false;
  }
  return true;
}

function drawTree(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  alpha: number,
): void {
  ctx.globalAlpha = alpha * 0.3;
  ctx.fillStyle = '#2f3a24';
  ctx.beginPath();
  ctx.arc(cx + r * 0.28, cy + r * 0.34, r, 0, Math.PI * 2);
  ctx.fill();

  const g = ctx.createRadialGradient(cx - r * 0.3, cy - r * 0.3, r * 0.1, cx, cy, r);
  g.addColorStop(0, '#7a9a55');
  g.addColorStop(1, '#41582c');
  ctx.globalAlpha = alpha;
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
}

void open(SAMPLE_URL).catch((err: unknown) => {
  panel.setStatus(`failed to load sample: ${String(err)}`);
  console.error(err);
});
