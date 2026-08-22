/**
 * Browser half of the text-label test.
 *
 * `scripts/text-test.ts` boots Vite, opens `text-page.html` in Chromium and
 * calls `window.textTest.run()`.
 *
 * What it proves:
 *
 *  1. **Geometry.** Every run's `PlanTextInfo.matrix` is compared against
 *     pdf.js' own ground truth for the same run — `Util.transform(viewport
 *     .transform, textItem.transform)` from `getTextContent()`, which is exactly
 *     the matrix pdf.js hands its canvas when it paints the page. Baselines must
 *     agree within 2 pt, orientation within half a degree, em size within 2%,
 *     and the `c`/`d` pair must be *negated* relative to pdf.js — that negation
 *     is the y-flip correction, and its absence is the mirrored/upside-down bug.
 *
 *  2. **Pixels.** A crop around a known label is rendered twice at the same dpi:
 *     once by pdf.js itself, once by our text pass. The two ink masks are
 *     cross-correlated over a ±4 pt search window; the best offset has to land
 *     within 2 pt of zero, i.e. our glyphs sit where pdf.js draws them.
 */

import { Util } from '#pdfjs';
import type { PDFPageProxy } from '#pdfjs';
import { loadPlanDocument } from '../src/core/loadPdf';
import { configurePdfWorker, PDFJS_ASSETS } from '../src/core/pdfWorker';
import { defaultLayerStyle, applyPreset } from '../src/core/project';
import { paintLayerItems } from '../src/engine';
import { createRenderer } from '../src/engine';
import { moody } from '../src/ui/presets';
import type { LayerStyle, Matrix, PlanDocument, PlanItem } from '../src/types';

const SAMPLE_URL = '/samples/tloris.pdf';

/**
 * Two crops: the label the brief names (unrotated), and a pair of labels CAD
 * rotated by 40° — the rotated one is where the y-flip bug actually shows,
 * because an unrotated run survives a missing flip by accident.
 */
interface Crop {
  id: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

const CROPS: Crop[] = [
  { id: 'crop-text', label: 'center za obiskovalce', x: 1150, y: 700, w: 220, h: 110 },
  { id: 'crop-text-rotated', label: 'otroško igrišče (40°)', x: 1195, y: 795, w: 130, h: 80 },
];

/** 4 output px per page pt — enough to correlate glyph strokes sub-point. */
const DPI = 288;

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface TextReport {
  ok: boolean;
  runs: number;
  checks: Check[];
  worst: { str: string; dx: number; dy: number; dAngleDeg: number }[];
  images: Record<string, string>;
}

const log = document.querySelector<HTMLPreElement>('#log');
const stage = document.querySelector<HTMLCanvasElement>('#stage');

function say(line: string): void {
  if (log) log.textContent = `${log.textContent ?? ''}\n${line}`;
  console.log(line);
}

function canvas2d(w: number, h: number): CanvasRenderingContext2D {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('no 2d context');
  return ctx;
}

/** Binary ink mask: 1 where the pixel is darker than `threshold`. */
function inkMask(ctx: CanvasRenderingContext2D, threshold = 170): Uint8Array {
  const { width, height } = ctx.canvas;
  const d = ctx.getImageData(0, 0, width, height).data;
  const mask = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    // Un-drawn pixels are transparent; treat them as paper.
    const a = d[i + 3] / 255;
    const lum = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) * a + 255 * (1 - a);
    mask[p] = lum < threshold ? 1 : 0;
  }
  return mask;
}

/**
 * Best (dx, dy) — in pixels — at which `probe` sits on top of `target` ink.
 * Scored as the fraction of probe ink that lands on target ink, so extra
 * linework in `target` cannot move the peak on its own.
 */
function bestOffset(
  probe: Uint8Array,
  target: Uint8Array,
  width: number,
  height: number,
  radius: number,
): { dx: number; dy: number; score: number; base: number } {
  let probeInk = 0;
  for (let i = 0; i < probe.length; i++) probeInk += probe[i];
  if (probeInk === 0) return { dx: 0, dy: 0, score: 0, base: 0 };

  let best = { dx: 0, dy: 0, score: -1, base: 0 };
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      let hit = 0;
      for (let y = 0; y < height; y++) {
        const ty = y + dy;
        if (ty < 0 || ty >= height) continue;
        const rowP = y * width;
        const rowT = ty * width;
        for (let x = 0; x < width; x++) {
          if (probe[rowP + x] === 0) continue;
          const tx = x + dx;
          if (tx < 0 || tx >= width) continue;
          hit += target[rowT + tx];
        }
      }
      const score = hit / probeInk;
      if (score > best.score) best = { dx, dy, score, base: 0 };
    }
  }
  // Score at zero offset, for the report.
  let hit0 = 0;
  for (let i = 0; i < probe.length; i++) if (probe[i]) hit0 += target[i];
  best.base = hit0 / probeInk;
  return best;
}

/* ------------------------------------------------------------------ */
/* Check 1 — run matrices against pdf.js' own ground truth              */
/* ------------------------------------------------------------------ */

interface TruthItem {
  str: string;
  /** `Util.transform(viewport.transform, item.transform)` — page pt, y-down. */
  device: Matrix;
}

async function groundTruth(page: PDFPageProxy): Promise<TruthItem[]> {
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent({ disableNormalization: true });
  const out: TruthItem[] = [];
  for (const raw of content.items) {
    const item = raw as { str?: string; transform?: number[] };
    if (typeof item.str !== 'string' || !item.transform) continue;
    if (item.str.trim().length === 0) continue;
    out.push({
      str: item.str,
      device: Util.transform(viewport.transform as number[], item.transform) as unknown as Matrix,
    });
  }
  return out;
}

function compareGeometry(
  doc: PlanDocument,
  truth: TruthItem[],
): { checks: Check[]; worst: TextReport['worst']; runs: number } {
  const ours = doc.items.filter((i): i is PlanItem & { text: NonNullable<PlanItem['text']> } =>
    Boolean(i.kind === 'text' && i.text),
  );

  // pdf.js emits its runs in the same content-stream order we do, so match by
  // string and take the nearest unused candidate — robust to the handful of
  // whitespace-only runs each side drops.
  const byStr = new Map<string, TruthItem[]>();
  for (const t of truth) {
    const list = byStr.get(t.str);
    if (list) list.push(t);
    else byStr.set(t.str, [t]);
  }

  let matched = 0;
  let unmatched = 0;
  let maxPos = 0;
  let maxAngle = 0;
  let maxSize = 0;
  let flipWrong = 0;
  const deltas: TextReport['worst'] = [];

  for (const item of ours) {
    const info = item.text;
    const candidates = byStr.get(info.str);
    if (!candidates || candidates.length === 0) {
      unmatched++;
      continue;
    }
    // Nearest candidate by baseline point.
    let bestAt = 0;
    let bestD = Infinity;
    for (let i = 0; i < candidates.length; i++) {
      const t = candidates[i].device;
      const d = Math.hypot(t[4] - info.x, t[5] - info.y);
      if (d < bestD) {
        bestD = d;
        bestAt = i;
      }
    }
    const truthItem = candidates.splice(bestAt, 1)[0];
    const t = truthItem.device;
    const m = info.matrix;
    matched++;

    const dx = m[4] - t[4];
    const dy = m[5] - t[5];
    const pos = Math.hypot(dx, dy);

    // pdf.js paints into y-up glyph space, we paint into y-down canvas text
    // space, so the second column must be exactly negated. That is the fix.
    const dAngle = Math.abs(Math.atan2(m[1], m[0]) - Math.atan2(t[1], t[0]));
    const dAngleDeg = (Math.min(dAngle, 2 * Math.PI - dAngle) * 180) / Math.PI;
    const emOurs = Math.hypot(m[2], m[3]);
    const emTruth = Math.hypot(t[2], t[3]);
    const dSize = emTruth > 0 ? Math.abs(emOurs - emTruth) / emTruth : 0;
    const flipOk =
      Math.abs(m[2] + t[2]) < 1e-3 * (1 + Math.abs(t[2])) &&
      Math.abs(m[3] + t[3]) < 1e-3 * (1 + Math.abs(t[3]));
    if (!flipOk) flipWrong++;

    if (pos > maxPos) maxPos = pos;
    if (dAngleDeg > maxAngle) maxAngle = dAngleDeg;
    if (dSize > maxSize) maxSize = dSize;
    deltas.push({ str: info.str, dx, dy, dAngleDeg });
  }

  deltas.sort((a, b) => Math.hypot(b.dx, b.dy) - Math.hypot(a.dx, a.dy));

  const checks: Check[] = [
    {
      name: 'every run matched a pdf.js run',
      ok: unmatched === 0 && matched === ours.length,
      detail: `${matched}/${ours.length} matched, ${unmatched} unmatched`,
    },
    {
      name: 'baseline within 2 pt of pdf.js',
      ok: maxPos < 2,
      detail: `max ${maxPos.toFixed(4)} pt`,
    },
    {
      name: 'orientation within 0.5°',
      ok: maxAngle < 0.5,
      detail: `max ${maxAngle.toFixed(4)}°`,
    },
    {
      name: 'em size within 2%',
      ok: maxSize < 0.02,
      detail: `max ${(maxSize * 100).toFixed(3)}%`,
    },
    {
      name: 'y-flip correction present on every run',
      ok: flipWrong === 0,
      detail:
        flipWrong === 0
          ? `all ${matched} runs negate pdf.js' c/d column (glyph space y-up -> canvas y-down)`
          : `${flipWrong} runs would render mirrored`,
    },
  ];
  return { checks, worst: deltas.slice(0, 5), runs: ours.length };
}

/* ------------------------------------------------------------------ */
/* Check 2 — pixels                                                     */
/* ------------------------------------------------------------------ */

/** pdf.js' own render of the crop, at `DPI`. */
async function referenceCrop(page: PDFPageProxy, crop: Crop): Promise<CanvasRenderingContext2D> {
  const scale = DPI / 72;
  const viewport = page.getViewport({
    scale,
    offsetX: -crop.x * scale,
    offsetY: -crop.y * scale,
  });
  const ctx = canvas2d(Math.round(crop.w * scale), Math.round(crop.h * scale));
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  await page.render({ canvas: ctx.canvas, canvasContext: ctx, viewport }).promise;
  return ctx;
}

/** Our text pass alone, same crop, same dpi, black on white. */
function ourTextCrop(
  doc: PlanDocument,
  crop: Crop,
  tweak?: (style: LayerStyle) => void,
): CanvasRenderingContext2D {
  const scale = DPI / 72;
  const ctx = canvas2d(Math.round(crop.w * scale), Math.round(crop.h * scale));
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.setTransform(scale, 0, 0, scale, -crop.x * scale, -crop.y * scale);

  const style = defaultLayerStyle();
  style.stroke.enabled = false;
  style.text.mode = 'color';
  style.text.color = '#000000';
  tweak?.(style);
  const texts = doc.items.filter((i) => i.kind === 'text');
  paintLayerItems(ctx, texts, style, { scale });
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return ctx;
}

function inkCount(ctx: CanvasRenderingContext2D, threshold = 170): number {
  const mask = inkMask(ctx, threshold);
  let n = 0;
  for (let i = 0; i < mask.length; i++) n += mask[i];
  return n;
}

/**
 * The inspector's Text controls have to actually reach the paint. Each knob is
 * exercised on the same crop and compared against the untouched render.
 */
function styleKnobChecks(doc: PlanDocument, crop: Crop): Check[] {
  const base = inkCount(ourTextCrop(doc, crop));
  const hidden = inkCount(ourTextCrop(doc, crop, (s) => (s.text.visible = false)));
  const haloed = inkCount(
    ourTextCrop(doc, crop, (s) => {
      s.text.halo.enabled = true;
      s.text.halo.color = '#000000';
      s.text.halo.width = 0.6;
      s.text.halo.opacity = 1;
    }),
  );
  const bigger = inkCount(ourTextCrop(doc, crop, (s) => (s.text.sizeScale = 2)));
  const faded = inkCount(
    ourTextCrop(doc, crop, (s) => (s.text.opacity = 0.15)),
    170,
  );
  const serif = ourTextCrop(doc, crop, (s) => (s.text.fontFamily = 'serif'));
  const sans = ourTextCrop(doc, crop);
  const serifMask = inkMask(serif);
  const sansMask = inkMask(sans);
  let differing = 0;
  for (let i = 0; i < serifMask.length; i++) if (serifMask[i] !== sansMask[i]) differing++;

  return [
    { name: 'text.visible=false hides labels', ok: base > 0 && hidden === 0, detail: `${base} → ${hidden} ink px` },
    { name: 'text.halo adds ink around glyphs', ok: haloed > base * 1.3, detail: `${base} → ${haloed} ink px` },
    { name: 'text.sizeScale=2 enlarges glyphs', ok: bigger > base * 2, detail: `${base} → ${bigger} ink px` },
    { name: 'text.opacity fades labels', ok: faded < base * 0.5, detail: `${base} → ${faded} ink px` },
    { name: 'text.fontFamily changes the face', ok: differing > base * 0.15, detail: `${differing} px differ` },
  ];
}

/** Red = pdf.js ink, blue = ours, near-black = both. */
function overlayImage(
  ref: CanvasRenderingContext2D,
  mine: CanvasRenderingContext2D,
): CanvasRenderingContext2D {
  const { width, height } = ref.canvas;
  const out = canvas2d(width, height);
  const a = inkMask(ref);
  const b = inkMask(mine);
  const img = out.createImageData(width, height);
  for (let i = 0, p = 0; i < a.length; i++, p += 4) {
    const r = a[i];
    const o = b[i];
    img.data[p] = r && o ? 20 : r ? 230 : 255;
    img.data[p + 1] = r && o ? 20 : 255 - (r + o) * 190;
    img.data[p + 2] = r && o ? 20 : o ? 230 : 255;
    img.data[p + 3] = 255;
  }
  out.putImageData(img, 0, 0);
  return out;
}

/* ------------------------------------------------------------------ */

async function run(): Promise<TextReport> {
  configurePdfWorker();
  say(`fetching ${SAMPLE_URL}`);
  const bytes = await (await fetch(SAMPLE_URL)).arrayBuffer();
  const { pdf, doc } = await loadPlanDocument(bytes, PDFJS_ASSETS);
  const page = await pdf.getPage(1);
  say(`page ${doc.pageSize.width}×${doc.pageSize.height} pt, ${doc.items.length} items`);

  const truth = await groundTruth(page);
  say(`pdf.js reports ${truth.length} text runs`);
  const geometry = compareGeometry(doc, truth);

  const pxPerPt = DPI / 72;
  const radius = Math.round(4 * pxPerPt);
  const checks: Check[] = [...geometry.checks, ...styleKnobChecks(doc, CROPS[0])];
  const images: Record<string, string> = {};

  const renderer = await createRenderer(doc);
  const project = applyPreset(doc, moody);

  for (const crop of CROPS) {
    say(`crop “${crop.label}” — rendering with pdf.js…`);
    const ref = await referenceCrop(page, crop);
    const mine = ourTextCrop(doc, crop);
    const { width, height } = ref.canvas;

    const offset = bestOffset(inkMask(mine), inkMask(ref), width, height, radius);
    const dxPt = offset.dx / pxPerPt;
    const dyPt = offset.dy / pxPerPt;
    checks.push({
      name: `ink aligns with pdf.js within 2 pt — ${crop.label}`,
      ok: Math.hypot(dxPt, dyPt) < 2 && offset.score > 0.5,
      detail:
        `best offset ${dxPt.toFixed(2)}, ${dyPt.toFixed(2)} pt ` +
        `(overlap ${(offset.score * 100).toFixed(1)}%, at zero offset ${(offset.base * 100).toFixed(1)}%)`,
    });

    images[`${crop.id}-ref`] = ref.canvas.toDataURL('image/png');
    images[`${crop.id}-ours`] = mine.canvas.toDataURL('image/png');
    images[`${crop.id}-overlay`] = overlayImage(ref, mine).canvas.toDataURL('image/png');

    // The deliverable: the Moody preset, same crop, as the user would see it.
    const result = await renderer.render(project, {
      dpi: DPI,
      viewport: { x: crop.x, y: crop.y, width: crop.w, height: crop.h },
    });
    // `render()` may hand back an OffscreenCanvas; copy into a DOM one to export.
    const moodyCtx = canvas2d(result.width, result.height);
    moodyCtx.drawImage(result.canvas as CanvasImageSource, 0, 0);
    images[crop.id] = moodyCtx.canvas.toDataURL('image/png');
    if (stage && crop === CROPS[0]) {
      stage.width = result.width;
      stage.height = result.height;
      stage.getContext('2d')?.drawImage(moodyCtx.canvas, 0, 0);
    }
  }
  renderer.dispose();

  for (const c of checks) say(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name} — ${c.detail}`);

  return {
    ok: checks.every((c) => c.ok),
    runs: geometry.runs,
    checks,
    worst: geometry.worst,
    images,
  };
}

declare global {
  interface Window {
    textTest: { run: () => Promise<TextReport> };
  }
}

window.textTest = { run };
say('ready');
