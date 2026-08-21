/**
 * Extraction sanity check.
 *
 *   npm run dump-layers            # samples/tloris.pdf
 *   npm run dump-layers -- file.pdf --json
 *
 * Prints per-layer item counts by kind plus the dominant fill/stroke colours,
 * so the extractor can be verified against what the PDF actually contains.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE_PDFJS_ASSETS } from './pdfjs-node';
import { loadPlanDocument } from '../src/core/loadPdf';
import type { ItemKind, PlanDocument, PlanItem } from '../src/types';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

interface ColorCount {
  color: string;
  count: number;
}

interface LayerReport {
  id: string;
  name: string;
  visible: boolean;
  total: number;
  kinds: Record<ItemKind, number>;
  circles: number;
  fills: ColorCount[];
  strokes: ColorCount[];
  textChars: number;
  bbox: { x: number; y: number; w: number; h: number } | null;
}

function topColors(counts: Map<string, number>, limit: number): ColorCount[] {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([color, count]) => ({ color, count }));
}

function buildReport(doc: PlanDocument, topN: number): LayerReport[] {
  const byLayer = new Map<string, PlanItem[]>();
  for (const item of doc.items) {
    let bucket = byLayer.get(item.layerId);
    if (!bucket) byLayer.set(item.layerId, (bucket = []));
    bucket.push(item);
  }

  const reports: LayerReport[] = [];
  for (const layer of doc.layers) {
    const items = byLayer.get(layer.id) ?? [];
    const kinds: Record<ItemKind, number> = {
      fill: 0,
      stroke: 0,
      fillstroke: 0,
      text: 0,
      image: 0,
    };
    const fills = new Map<string, number>();
    const strokes = new Map<string, number>();
    let circles = 0;
    let textChars = 0;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;

    for (const it of items) {
      kinds[it.kind]++;
      if (it.isCircleLike) circles++;
      if (it.text) textChars += it.text.str.length;
      if (it.fillColor && it.kind !== 'stroke') {
        fills.set(it.fillColor, (fills.get(it.fillColor) ?? 0) + 1);
      }
      if (it.strokeColor && it.kind !== 'fill') {
        strokes.set(it.strokeColor, (strokes.get(it.strokeColor) ?? 0) + 1);
      }
      if (it.bbox.w > 0 || it.bbox.h > 0 || it.kind === 'text') {
        x0 = Math.min(x0, it.bbox.x);
        y0 = Math.min(y0, it.bbox.y);
        x1 = Math.max(x1, it.bbox.x + it.bbox.w);
        y1 = Math.max(y1, it.bbox.y + it.bbox.h);
      }
    }

    reports.push({
      id: layer.id,
      name: layer.name,
      visible: layer.visible,
      total: items.length,
      kinds,
      circles,
      fills: topColors(fills, topN),
      strokes: topColors(strokes, topN),
      textChars,
      bbox: Number.isFinite(x0) ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null,
    });
  }
  return reports;
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}
function padStart(s: string, n: number): string {
  return s.length >= n ? s : ' '.repeat(n - s.length) + s;
}

function printReport(doc: PlanDocument, reports: LayerReport[]): void {
  const { pageSize, stats } = doc;
  console.log('');
  console.log(
    `page      ${pageSize.width.toFixed(1)} x ${pageSize.height.toFixed(1)} pt   rotate=${pageSize.rotation}`,
  );
  console.log(
    `ops       ${stats.opCount.toLocaleString()}   OC blocks ${stats.ocBlocks.toLocaleString()}   items ${doc.items.length.toLocaleString()}   skipped(clip/empty) ${stats.skipped.toLocaleString()}`,
  );
  console.log(`extract   ${stats.ms.toFixed(0)} ms`);
  console.log('');

  const nameW = Math.max(4, ...reports.map((r) => r.name.length));
  const header =
    pad('layer', nameW) +
    padStart('id', 8) +
    padStart('total', 9) +
    padStart('fill', 8) +
    padStart('strok', 8) +
    padStart('f+s', 7) +
    padStart('text', 7) +
    padStart('img', 6) +
    padStart('circ', 7);
  console.log(header);
  console.log('-'.repeat(header.length));

  for (const r of reports) {
    console.log(
      pad(r.name, nameW) +
        padStart(r.id, 8) +
        padStart(r.total.toLocaleString(), 9) +
        padStart(String(r.kinds.fill), 8) +
        padStart(String(r.kinds.stroke), 8) +
        padStart(String(r.kinds.fillstroke), 7) +
        padStart(String(r.kinds.text), 7) +
        padStart(String(r.kinds.image), 6) +
        padStart(String(r.circles), 7),
    );
  }

  console.log('');
  console.log('colours (top 6 by item count)');
  console.log('');
  for (const r of reports) {
    if (r.total === 0) continue;
    console.log(`  ${r.name}  [${r.id}]  ${r.total.toLocaleString()} items`);
    if (r.bbox) {
      console.log(
        `      bbox   ${r.bbox.x.toFixed(0)}, ${r.bbox.y.toFixed(0)}  ${r.bbox.w.toFixed(0)} x ${r.bbox.h.toFixed(0)} pt`,
      );
    }
    if (r.fills.length) {
      console.log(
        `      fill   ${r.fills.map((c) => `${c.color} x${c.count}${rgb01(c.color)}`).join('  ')}`,
      );
    }
    if (r.strokes.length) {
      console.log(
        `      strok  ${r.strokes.map((c) => `${c.color} x${c.count}${rgb01(c.color)}`).join('  ')}`,
      );
    }
    if (r.textChars) console.log(`      text   ${r.textChars} chars`);
    console.log('');
  }
}

/** Show the 0..1 float triple too, since the CAD source is specified that way. */
function rgb01(hex: string): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return '';
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  return ` (${r.toFixed(2)},${g.toFixed(2)},${b.toFixed(2)})`;
}

function printCircleHistogram(doc: PlanDocument): void {
  const circles = doc.items.filter((i) => i.circle);
  if (circles.length === 0) return;
  const byLayerColor = new Map<string, { n: number; rMin: number; rMax: number; rSum: number }>();
  for (const it of circles) {
    const layer = doc.layerById.get(it.layerId)?.name ?? it.layerId;
    const key = `${layer} ${it.fillColor ?? '-'}`;
    let e = byLayerColor.get(key);
    if (!e) byLayerColor.set(key, (e = { n: 0, rMin: Infinity, rMax: -Infinity, rSum: 0 }));
    const r = it.circle!.r;
    e.n++;
    e.rSum += r;
    e.rMin = Math.min(e.rMin, r);
    e.rMax = Math.max(e.rMax, r);
  }
  console.log(`circle-like closed paths: ${circles.length.toLocaleString()} (tree-symbol candidates)`);
  for (const [key, e] of [...byLayerColor.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 12)) {
    console.log(
      `      ${pad(key, 34)} n=${padStart(String(e.n), 6)}  r ${e.rMin.toFixed(1)}..${e.rMax.toFixed(1)} pt (mean ${(e.rSum / e.n).toFixed(1)})`,
    );
  }
  console.log('');
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const file = argv.find((a) => !a.startsWith('--')) ?? join(projectRoot, 'samples', 'tloris.pdf');
  const path = resolve(projectRoot, file);

  const bytes = new Uint8Array(await readFile(path));
  const { pdf, doc } = await loadPlanDocument(bytes, NODE_PDFJS_ASSETS);
  const reports = buildReport(doc, 6);

  if (json) {
    console.log(JSON.stringify({ pageSize: doc.pageSize, stats: doc.stats, layers: reports }, null, 2));
  } else {
    console.log(`\n${path}`);
    printReport(doc, reports);
    printCircleHistogram(doc);
  }

  await pdf.destroy();
}

await main();
