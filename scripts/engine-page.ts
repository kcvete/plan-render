/**
 * Browser half of the engine test.
 *
 * `scripts/engine-test.ts` boots Vite, opens `engine-page.html` in Chromium and
 * calls `window.engineTest.run()`. Everything that needs a real canvas, a real
 * WebGL2 context and a real `CompressionStream` runs here; the Node side only
 * orchestrates and writes files.
 *
 * The assertions cover the things the engine contract actually promises:
 * correctness of the paint, the 43k-stroke performance budget, determinism,
 * seam-free tiling, effect wiring, symbol replacement, and a 200 dpi export of
 * the real sample without a full-size canvas.
 */

import { applyPreset, createProject, defaultLegend, type Preset } from '../src/core/project';
import { legendBox } from '../src/engine/annotations';
import { loadPlanDocument } from '../src/core/loadPdf';
import { configurePdfWorker } from '../src/core/pdfWorker';
import {
  computeClosedFlags,
  createBlurBackend,
  createRenderer,
  encodePngStreaming,
  exportPngWith,
  PlanRenderer,
  planSymbols,
  supportsStreamingPng,
} from '../src/engine';
import type { PlanDocument, Project } from '../src/types';

const SAMPLE_URL = '/samples/tloris.pdf';

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  ms?: number;
}

export interface EngineReport {
  ok: boolean;
  blurBackend: string;
  streamingPng: boolean;
  layers: { name: string; id: string; items: number; closed: number; circles: number }[];
  checks: Check[];
  images: Record<string, string>;
}

const log = document.querySelector<HTMLPreElement>('#log');
const stage = document.querySelector<HTMLCanvasElement>('#stage');

function say(line: string): void {
  if (log) log.textContent = `${log.textContent ?? ''}\n${line}`;
  console.log(line);
}

/* ------------------------------------------------------------------ */
/* A light-sage preset, defined here so the engine test does not depend */
/* on src/ui (owned by another agent).                                  */
/* ------------------------------------------------------------------ */

const TEST_PRESET: Preset = {
  name: 'Moody (engine test)',
  background: { mode: 'color', color: '#ffffff', grain: 0.03, vignette: 0 },
  layers: {
    '*': { stroke: { enabled: false } },
    // The site boundary is a single closed polyline; textured, it becomes the
    // sage ground the reference render sits on.
    'območje': {
      fill: { mode: 'texture', textureId: 'sage', opacity: 1, scale: 0.55 },
      effects: {
        dropShadow: {
          enabled: true,
          blur: 9,
          offsetX: 3,
          offsetY: 6,
          color: '#6b6a5e',
          opacity: 0.35,
        },
      },
    },
    'skica hatchi': {
      fill: { mode: 'texture', textureId: 'sage', opacity: 1, scale: 0.55 },
      effects: { feather: 1.2 },
    },
    plastnice1m: {
      stroke: { enabled: true, mode: 'color', color: '#f4f1e8', width: 0.7, opacity: 0.42 },
    },
    skica: {
      stroke: { enabled: true, mode: 'color', color: '#c9a05a', width: 0.5, opacity: 0.45 },
    },
    suhozidi: { fill: { mode: 'color', color: '#cfc7b4' } },
    vodotoki: {
      fill: { mode: 'color', color: '#7f95a6' },
      effects: {
        innerShadow: {
          enabled: true,
          blur: 3,
          offsetX: 1.5,
          offsetY: 2,
          color: '#2c3d4a',
          opacity: 0.55,
        },
      },
    },
    vegetacija: {
      symbols: {
        mode: 'trees',
        spriteSet: 'mixed',
        minRadius: 2.5,
        maxRadius: 30,
        scale: 1.15,
        shadow: {
          enabled: true,
          blur: 4,
          offsetX: 5,
          offsetY: 6,
          color: '#33402a',
          opacity: 0.42,
        },
      },
    },
    objekti: {
      fill: { mode: 'color', color: '#fbfaf7' },
      stroke: { enabled: true, mode: 'color', color: '#9a958c', width: 0.9 },
      effects: {
        dropShadow: {
          enabled: true,
          blur: 3,
          offsetX: 2,
          offsetY: 3,
          color: '#5a5648',
          opacity: 0.45,
        },
      },
    },
  },
  order: [
    'območje',
    'skica hatchi',
    'plastnice1m',
    'skica',
    'suhozidi',
    'vodotoki',
    'vegetacija',
    'objekti',
  ],
};

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function ctxOf(canvas: HTMLCanvasElement | OffscreenCanvas): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('no 2d context');
  return ctx as unknown as CanvasRenderingContext2D;
}

function pixels(canvas: HTMLCanvasElement | OffscreenCanvas): ImageData {
  return ctxOf(canvas).getImageData(0, 0, canvas.width, canvas.height);
}

function hashPixels(image: ImageData): string {
  let h = 0x811c9dc5;
  const d = image.data;
  for (let i = 0; i < d.length; i += 4) {
    h ^= d[i] | (d[i + 1] << 8) | (d[i + 2] << 16) | (d[i + 3] << 24);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

/** Fraction of pixels that are not the background wash, and their mean colour. */
function coverage(image: ImageData): { ink: number; mean: [number, number, number] } {
  const d = image.data;
  let ink = 0;
  let r = 0;
  let g = 0;
  let b = 0;
  const total = d.length / 4;
  for (let i = 0; i < d.length; i += 4) {
    r += d[i];
    g += d[i + 1];
    b += d[i + 2];
    if (d[i] < 250 || d[i + 1] < 250 || d[i + 2] < 250) ink++;
  }
  return { ink: ink / total, mean: [r / total, g / total, b / total] };
}

function diff(a: ImageData, b: ImageData): { max: number; mean: number } {
  let max = 0;
  let sum = 0;
  const n = a.data.length;
  for (let i = 0; i < n; i++) {
    const d = Math.abs(a.data[i] - b.data[i]);
    if (d > max) max = d;
    sum += d;
  }
  return { max, mean: sum / n };
}

/** Diff with enough detail to localise a seam: where, how many, and a picture. */
function diffDetail(
  a: ImageData,
  b: ImageData,
): { max: number; mean: number; over16: number; at: [number, number]; canvas: HTMLCanvasElement } {
  const w = a.width;
  const h = a.height;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const image = new ImageData(w, h);
  let max = 0;
  let sum = 0;
  let over16 = 0;
  let at: [number, number] = [0, 0];
  for (let p = 0, i = 0; p < w * h; p++, i += 4) {
    const dr = Math.abs(a.data[i] - b.data[i]);
    const dg = Math.abs(a.data[i + 1] - b.data[i + 1]);
    const db = Math.abs(a.data[i + 2] - b.data[i + 2]);
    const d = Math.max(dr, dg, db);
    sum += dr + dg + db + Math.abs(a.data[i + 3] - b.data[i + 3]);
    if (d > max) {
      max = d;
      at = [p % w, Math.floor(p / w)];
    }
    if (d > 16) over16++;
    const v = Math.min(255, d * 8);
    image.data[i] = v;
    image.data[i + 1] = v;
    image.data[i + 2] = v;
    image.data[i + 3] = 255;
  }
  ctxOf(out).putImageData(image, 0, 0);
  return { max, mean: sum / a.data.length, over16, at, canvas: out };
}

async function toDataUrl(canvas: HTMLCanvasElement | OffscreenCanvas, maxWidth = 1600): Promise<string> {
  const scale = Math.min(1, maxWidth / canvas.width);
  const w = Math.round(canvas.width * scale);
  const h = Math.round(canvas.height * scale);
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d');
  if (!ctx) throw new Error('no 2d context');
  ctx.drawImage(canvas, 0, 0, w, h);
  return out.toDataURL('image/png');
}

function onlyLayers(doc: PlanDocument, base: Project, names: string[]): Project {
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  const project: Project = { ...base, styles: { ...base.styles } };
  for (const layer of doc.layers) {
    const style = { ...project.styles[layer.id] };
    style.visible = wanted.has(layer.name.toLowerCase());
    project.styles[layer.id] = style;
  }
  return project;
}

/** Extract the sample once. Shared by `run()` and the tile-blur probe. */
async function loadDoc(): Promise<PlanDocument> {
  configurePdfWorker();
  const bytes = await (await fetch(SAMPLE_URL)).arrayBuffer();
  const { doc } = await loadPlanDocument(bytes, {
    standardFontDataUrl: new URL('/pdfjs/standard_fonts/', location.origin).href,
    cMapUrl: new URL('/pdfjs/cmaps/', location.origin).href,
  });
  return doc;
}

/* ------------------------------------------------------------------ */
/* The run                                                             */
/* ------------------------------------------------------------------ */

async function run(): Promise<EngineReport> {
  const checks: Check[] = [];
  const images: Record<string, string> = {};
  const add = (name: string, ok: boolean, detail: string, ms?: number): void => {
    checks.push({ name, ok, detail, ms });
    say(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}${ms !== undefined ? ` (${ms.toFixed(0)} ms)` : ''}`);
  };

  /* ---- 0. blur orientation (GL and Canvas2D must agree with the source) ---- */
  {
    const backend = createBlurBackend(true);
    const src = document.createElement('canvas');
    src.width = 64;
    src.height = 64;
    const sctx = ctxOf(src);
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(4, 4, 24, 24); // top-left quadrant
    const dst = document.createElement('canvas');
    dst.width = 64;
    dst.height = 64;
    backend.blurInto(ctxOf(dst), src, 64, 64, 2);
    const d = pixels(dst).data;
    let sx = 0;
    let sy = 0;
    let mass = 0;
    for (let p = 0, i = 0; p < 64 * 64; p++, i += 4) {
      const a = d[i + 3];
      if (a === 0) continue;
      sx += (p % 64) * a;
      sy += Math.floor(p / 64) * a;
      mass += a;
    }
    const cx = mass ? sx / mass : -1;
    const cy = mass ? sy / mass : -1;
    add(
      `blur orientation (${backend.kind})`,
      mass > 0 && Math.abs(cx - 16) < 2 && Math.abs(cy - 16) < 2,
      `centroid ${cx.toFixed(1)},${cy.toFixed(1)} — expected ~16,16`,
    );
    backend.dispose();
  }

  configurePdfWorker();
  const bytes = await (await fetch(SAMPLE_URL)).arrayBuffer();
  const t0 = performance.now();
  const { doc } = await loadPlanDocument(bytes, {
    standardFontDataUrl: new URL('/pdfjs/standard_fonts/', location.origin).href,
    cMapUrl: new URL('/pdfjs/cmaps/', location.origin).href,
  });
  add(
    'extract sample',
    doc.items.length > 47_000 && doc.layers.length === 11,
    `${doc.items.length} items, ${doc.layers.length} layers`,
    performance.now() - t0,
  );

  const renderer = (await createRenderer(doc, { preferWebGL: true })) as PlanRenderer;
  const closed = computeClosedFlags(doc.items);

  const layerInfo = doc.layers.map((layer) => {
    const items = doc.items.filter((i) => i.layerId === layer.id);
    return {
      name: layer.name,
      id: layer.id,
      items: items.length,
      closed: items.filter((i) => closed[i.index] === 1).length,
      circles: items.filter((i) => i.isCircleLike).length,
    };
  });

  /* ---- 1. plain render reproduces the PDF ---- */
  const plain = createProject(doc, 'as-is');
  const plainResult = await renderer.render(plain, { dpi: 36 });
  const plainPixels = pixels(plainResult.canvas);
  const plainCover = coverage(plainPixels);
  add(
    'render as-is',
    plainResult.width === 1685 && plainCover.ink > 0.2,
    `${plainResult.width}×${plainResult.height}, ink ${(plainCover.ink * 100).toFixed(1)}%`,
    plainResult.ms,
  );
  images['as-is'] = await toDataUrl(plainResult.canvas);

  /* ---- 2. the 43k-stroke layer, alone, at preview resolution ---- */
  const hatch = onlyLayers(doc, plain, ['skica hatchi']);
  // Warm the pipeline so the measurement is steady-state, not first-run JIT.
  await renderer.render(hatch, { dpi: 24, preview: true });
  const hatchResult = await renderer.render(hatch, { dpi: 30, preview: true });
  add(
    'skica hatchi (43,958 items) at preview res',
    hatchResult.ms < 1000,
    `${hatchResult.width}×${hatchResult.height} in ${hatchResult.ms.toFixed(0)} ms — budget 1000 ms`,
    hatchResult.ms,
  );

  const contours = onlyLayers(doc, plain, ['plastnice1m']);
  const contourResult = await renderer.render(contours, { dpi: 30, preview: true });
  add(
    'plastnice1m contours at preview res',
    contourResult.ms < 1000,
    `${contourResult.ms.toFixed(0)} ms`,
    contourResult.ms,
  );

  /* ---- 3. styled render ---- */
  const styled = applyPreset(doc, TEST_PRESET);
  const styledResult = await renderer.render(styled, { dpi: 72 });
  const styledPixels = pixels(styledResult.canvas);
  const styledCover = coverage(styledPixels);
  add(
    'styled render (preset)',
    styledCover.ink > 0.25 && styledResult.ms < 20_000,
    `ink ${(styledCover.ink * 100).toFixed(1)}%, mean rgb ` +
      styledCover.mean.map((v) => v.toFixed(0)).join('/'),
    styledResult.ms,
  );
  images['styled'] = await toDataUrl(styledResult.canvas);
  if (stage) {
    stage.width = styledResult.canvas.width;
    stage.height = styledResult.canvas.height;
    ctxOf(stage).drawImage(styledResult.canvas as CanvasImageSource, 0, 0);
  }

  /* ---- 4. symbol replacement actually replaces ---- */
  const vegLayer = doc.layers.find((l) => l.name === 'vegetacija');
  const vegStyle = vegLayer ? styled.styles[vegLayer.id] : null;
  const plan = vegStyle ? planSymbols(renderer.itemsFor(vegLayer!.id), vegStyle.symbols) : null;
  add(
    'symbol plan on vegetacija',
    !!plan && plan.placements.length > 250 && plan.placements.length === plan.skip.size,
    plan ? `${plan.placements.length} circles claimed, max r ${plan.maxRadius.toFixed(1)} pt` : 'no layer',
  );

  // Turning symbols off must visibly change the render (proves sprites paint).
  const noTrees: Project = { ...styled, styles: { ...styled.styles } };
  if (vegLayer) {
    const s = noTrees.styles[vegLayer.id];
    noTrees.styles[vegLayer.id] = { ...s, symbols: { ...s.symbols, mode: 'none' } };
  }
  const noTreesResult = await renderer.render(noTrees, { dpi: 72 });
  const treeDiff = diff(styledPixels, pixels(noTreesResult.canvas));
  add(
    'tree sprites change the image',
    treeDiff.mean > 0.5,
    `mean channel delta ${treeDiff.mean.toFixed(2)}, max ${treeDiff.max}`,
  );

  /* ---- 5. determinism ---- */
  const again = await renderer.render(styled, { dpi: 72 });
  const hashA = hashPixels(styledPixels);
  const hashB = hashPixels(pixels(again.canvas));
  add('determinism (same input → same pixels)', hashA === hashB, `${hashA} vs ${hashB}`);

  /* ---- 6. tiling is seam-free ---- */
  const single = await renderer.render(styled, { dpi: 30, maxTile: 8192 });
  const singlePixels = pixels(single.canvas);
  let progressSeen = 0;
  const tiled = await renderer.render(styled, {
    dpi: 30,
    maxTile: 400,
    onProgress: (f) => {
      progressSeen = f;
    },
  });
  const tileDiff = diffDetail(singlePixels, pixels(tiled.canvas));
  add(
    'tiled render matches single-shot',
    tileDiff.over16 / (single.width * single.height) < 0.0005 &&
      tileDiff.mean < 0.5 &&
      progressSeen === 1,
    `max delta ${tileDiff.max} at ${tileDiff.at.join(',')}, ` +
      `${tileDiff.over16} px over 16 (of ${single.width * single.height}), ` +
      `mean ${tileDiff.mean.toFixed(3)}, progress ${progressSeen}`,
    tiled.ms,
  );
  images['tiled'] = await toDataUrl(tiled.canvas);
  images['tile-diff'] = await toDataUrl(tileDiff.canvas);

  // Isolate: which single layer, on its own, does not survive tiling?
  // A handful of pixels differ wherever a shape's antialiased edge meets a tile
  // seam, so the bar is "how much of the image moved", not "did anything move".
  const offenders: string[] = [];
  let worst = 0;
  for (const layer of doc.layers) {
    const solo = onlyLayers(doc, styled, [layer.name]);
    const a = await renderer.render(solo, { dpi: 30, maxTile: 8192 });
    const aPix = pixels(a.canvas);
    const b = await renderer.render(solo, { dpi: 30, maxTile: 400 });
    const d = diffDetail(aPix, pixels(b.canvas));
    const fraction = d.over16 / (a.width * a.height);
    worst = Math.max(worst, fraction);
    if (fraction > 0.0002 || d.mean > 0.05) {
      offenders.push(
        `${layer.name}(${d.over16} px over 16, mean ${d.mean.toFixed(3)}, max ${d.max})`,
      );
    }
  }
  add(
    'no single layer breaks under tiling',
    offenders.length === 0,
    offenders.length
      ? offenders.join(', ')
      : `every layer tiles cleanly (worst ${(worst * 100).toFixed(4)}% of pixels)`,
  );

  /* ---- 7. effects are wired ---- */
  const flat: Project = { ...styled, styles: { ...styled.styles } };
  for (const id of Object.keys(flat.styles)) {
    const s = flat.styles[id];
    flat.styles[id] = {
      ...s,
      effects: {
        feather: 0,
        grain: 0,
        grainScale: 1,
        innerShadow: { ...s.effects.innerShadow, enabled: false },
        dropShadow: { ...s.effects.dropShadow, enabled: false },
      },
    };
  }
  const flatResult = await renderer.render(flat, { dpi: 72 });
  images['no-effects'] = await toDataUrl(flatResult.canvas);
  const effectDiff = diff(styledPixels, pixels(flatResult.canvas));
  add(
    'effects change the image',
    effectDiff.mean > 0.05,
    `mean channel delta ${effectDiff.mean.toFixed(3)}, max ${effectDiff.max}`,
  );

  /* ---- 8. streaming PNG encoder round-trips ---- */
  if (supportsStreamingPng()) {
    const W = 137;
    const H = 91;
    const source = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        source[i] = (x * 7) & 0xff;
        source[i + 1] = (y * 11) & 0xff;
        source[i + 2] = (x ^ y) & 0xff;
        source[i + 3] = 255;
      }
    }
    const band = 17;
    const blob = await encodePngStreaming({
      width: W,
      height: H,
      bandHeight: band,
      produce: async (_i, y, h) => source.slice(y * W * 4, (y + h) * W * 4),
    });
    const bitmap = await createImageBitmap(blob);
    const check = document.createElement('canvas');
    check.width = W;
    check.height = H;
    ctxOf(check).drawImage(bitmap, 0, 0);
    const back = pixels(check).data;
    let mismatch = 0;
    for (let i = 0; i < back.length; i++) if (back[i] !== source[i]) mismatch++;
    add(
      'streaming PNG round-trip',
      bitmap.width === W && bitmap.height === H && mismatch === 0,
      `${bitmap.width}×${bitmap.height}, ${mismatch} byte mismatches across ${band}-row bands`,
    );
  } else {
    add('streaming PNG round-trip', false, 'CompressionStream unavailable');
  }

  /* ---- 9. 200 dpi export of the real page ---- */
  const t200 = performance.now();
  let exported = 0;
  const blob = await exportPngWith(renderer, styled, {
    dpi: 200,
    onProgress: (f) => {
      exported = f;
    },
  });
  const ms200 = performance.now() - t200;
  const header = new Uint8Array(await blob.slice(0, 33).arrayBuffer());
  const view = new DataView(header.buffer);
  const sigOk =
    header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47;
  const pngW = view.getUint32(16, false);
  const pngH = view.getUint32(20, false);
  add(
    'exportPng at 200 dpi',
    sigOk && pngW === 9361 && pngH === 6622 && blob.size > 100_000 && exported === 1,
    `${pngW}×${pngH}, ${(blob.size / 1e6).toFixed(1)} MB, progress ${exported}`,
    ms200,
  );

  /* ---- 10. the legend stays on the sheet ---- */
  // Font size, row height and column width are all live sliders whose upper
  // bounds are a fraction of the page, so an eleven-row legend at 40 pt is a
  // card several times taller than the drawing. It used to run straight off the
  // bottom edge, taking most of its own rows with it and leaving no hint that
  // anything was missing.
  {
    const page = doc.pageSize;
    const base = defaultLegend(page);
    const modest = legendBox({ ...base, enabled: true }, 11, page);
    const huge = legendBox(
      { ...base, enabled: true, fontSize: 90, rowHeight: 320, columnWidth: 900, columns: 1 },
      11,
      page,
    );
    add(
      'a modest legend is left exactly where it was placed',
      modest.x === base.x &&
        modest.y === base.y &&
        modest.visible === 11 &&
        modest.truncated === 0,
      `${modest.x.toFixed(0)},${modest.y.toFixed(0)} pt, ${modest.visible} rows shown`,
    );
    add(
      'an oversized legend is clamped to the sheet and reports the overflow',
      huge.x >= 0 &&
        huge.y >= 0 &&
        huge.x + huge.w <= page.width + 0.5 &&
        huge.y + huge.h <= page.height + 0.5 &&
        huge.visible + huge.truncated === 11 &&
        huge.truncated > 0,
      `card ${huge.w.toFixed(0)}×${huge.h.toFixed(0)} at ${huge.x.toFixed(0)},${huge.y.toFixed(0)} ` +
        `on a ${page.width.toFixed(0)}×${page.height.toFixed(0)} pt sheet — ` +
        `${huge.visible} rows shown, ${huge.truncated} more`,
    );
  }

  renderer.dispose();

  const report: EngineReport = {
    ok: checks.every((c) => c.ok),
    blurBackend: renderer.blurBackend,
    streamingPng: supportsStreamingPng(),
    layers: layerInfo,
    checks,
    images,
  };
  say(`\nblur backend: ${report.blurBackend}`);
  say(report.ok ? '\nALL CHECKS PASSED' : '\nSOME CHECKS FAILED');
  return report;
}


/* ------------------------------------------------------------------ */
/* Tiled-vs-single blur probe                                          */
/* ------------------------------------------------------------------ */

export interface TileBlurReport {
  dpi: number;
  /** Region of the page measured, page pt. */
  region: { x: number; y: number; width: number; height: number };
  width: number;
  height: number;
  maxTile: number;
  /** With the preset's blur (feather, inner/drop shadow, clip feather) on. */
  withBlur: { max: number; mean: number; over16: number; fraction: number };
  /** The identical comparison with every blur switched off. */
  withoutBlur: { max: number; mean: number; over16: number; fraction: number };
  singleMs: number;
  tiledMs: number;
  images: Record<string, string>;
}

/**
 * How far a tiled render drifts from a single-canvas one, at export resolution,
 * with and without blur.
 *
 * `run()`'s own tiling check is at 30 dpi over the whole sheet, where a blur
 * sigma is a couple of pixels and the difference hides inside the antialiasing.
 * This one measures at the resolution people actually export at, over a region
 * small enough for two full canvases to coexist, and splits the delta into
 * "blur on" and "blur off" so the cause is attributable rather than asserted.
 */
async function runTileBlur(
  opts: { dpi?: number; maxTile?: number } = {},
): Promise<TileBlurReport> {
  const dpi = opts.dpi ?? 200;
  const maxTile = opts.maxTile ?? 1024;
  const doc = await loadDoc();
  const renderer = new PlanRenderer(doc, true);
  const styled = applyPreset(doc, TEST_PRESET);

  // A window over the middle of the site: big enough to hold several tiles at
  // `maxTile`, small enough that two canvases plus a diff fit in memory.
  const region = {
    x: doc.pageSize.width * 0.28,
    y: doc.pageSize.height * 0.3,
    width: 1200,
    height: 900,
  };

  const noBlur: Project = { ...styled, styles: { ...styled.styles } };
  for (const id of Object.keys(noBlur.styles)) {
    const st = noBlur.styles[id] as (typeof noBlur.styles)[string];
    noBlur.styles[id] = {
      ...st,
      effects: {
        ...st.effects,
        feather: 0,
        innerShadow: { ...st.effects.innerShadow, enabled: false },
        dropShadow: { ...st.effects.dropShadow, enabled: false },
      },
    };
  }
  if (noBlur.clip) noBlur.clip = { ...noBlur.clip, feather: 0, shadow: { ...noBlur.clip.shadow, enabled: false } };

  const images: Record<string, string> = {};

  const compare = async (
    project: Project,
    tag: string,
  ): Promise<{ max: number; mean: number; over16: number; fraction: number; singleMs: number; tiledMs: number }> => {
    const single = await renderer.render(project, { dpi, viewport: region, maxTile: 8192 });
    const singlePixels = pixels(single.canvas);
    const tiled = await renderer.render(project, { dpi, viewport: region, maxTile });
    const d = diffDetail(singlePixels, pixels(tiled.canvas));
    images[`${tag}-diff`] = await toDataUrl(d.canvas);
    images[`${tag}-single`] = await toDataUrl(single.canvas);
    return {
      max: d.max,
      mean: d.mean,
      over16: d.over16,
      fraction: d.over16 / (single.width * single.height),
      singleMs: single.ms,
      tiledMs: tiled.ms,
    };
  };

  const withBlur = await compare(styled, 'blur-on');
  const withoutBlur = await compare(noBlur, 'blur-off');
  const px = { w: Math.round((region.width * dpi) / 72), h: Math.round((region.height * dpi) / 72) };
  renderer.dispose();

  say(
    `tile-blur @${dpi} dpi, ${px.w}×${px.h}, maxTile ${maxTile}: ` +
      `blur on max ${withBlur.max} / ${(withBlur.fraction * 100).toFixed(4)}% over 16; ` +
      `blur off max ${withoutBlur.max} / ${(withoutBlur.fraction * 100).toFixed(4)}% over 16`,
  );

  return {
    dpi,
    region,
    width: px.w,
    height: px.h,
    maxTile,
    withBlur,
    withoutBlur,
    singleMs: withBlur.singleMs,
    tiledMs: withBlur.tiledMs,
    images,
  };
}

declare global {
  interface Window {
    engineTest: {
      run(): Promise<EngineReport>;
      tileBlur(opts?: { dpi?: number; maxTile?: number }): Promise<TileBlurReport>;
    };
  }
}

window.engineTest = { run, tileBlur: runTileBlur };
say('ready');
