/**
 * Browser half of the layered-PDF export check.
 *
 * `scripts/pdf-export-check.ts` boots Vite, opens `pdf-export-page.html` in
 * Chromium and calls `window.pdfExportTest.run()`. Everything that needs a real
 * canvas — the engine's per-layer rasters, the JPEG encoder, and rendering the
 * finished file back with pdf.js — happens here; the Node side only
 * orchestrates, writes the artefacts and asserts on the optional-content
 * groups.
 */

import { getDocument } from 'pdfjs-dist';
import { generateTreeSprites } from '../src/assets/sprites';
import { generateTexture } from '../src/assets/textures';
import { loadPlanDocument } from '../src/core/loadPdf';
import { configurePdfWorker, PDFJS_ASSETS } from '../src/core/pdfWorker';
import { applyPreset, createProject } from '../src/core/project';
import { setAssetProvider } from '../src/engine';
import { exportLayeredPdfReport, type LayerMode } from '../src/export/pdfExport';
import { presetById } from '../src/ui';
import type { PlanDocument, Project } from '../src/types';

const SAMPLE_URL = '/samples/tloris.pdf';

export interface PdfExportTestReport {
  ok: boolean;
  error?: string;
  pdfBase64: string;
  pngBase64: string;
  pageSize: { width: number; height: number };
  layerNames: string[];
  layers: {
    name: string;
    mode: LayerMode;
    on: boolean;
    vectorRuns: number;
    rasterPixels: number;
  }[];
  bytes: number;
  exportMs: number;
  renderedSize: [number, number];
  /** OCG names pdf.js finds in the *exported* file, read back in the browser. */
  readBackNames: string[];
}

const log = document.querySelector<HTMLPreElement>('#log');
const stage = document.querySelector<HTMLCanvasElement>('#stage');

function say(line: string): void {
  if (log) log.textContent = `${log.textContent ?? ''}\n${line}`;
  console.log(line);
}

setAssetProvider({ generateTexture, generateTreeSprites });

let docPromise: Promise<PlanDocument> | null = null;

async function sampleDocument(): Promise<PlanDocument> {
  docPromise ??= (async () => {
    configurePdfWorker();
    const bytes = await (await fetch(SAMPLE_URL)).arrayBuffer();
    const { doc } = await loadPlanDocument(bytes, PDFJS_ASSETS);
    return doc;
  })();
  return await docPromise;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/**
 * Re-open the bytes we just wrote and rasterise page 1, so the check produces
 * an image of the *exported file* rather than of the renderer that fed it. The
 * default optional-content configuration is used, i.e. exactly what a viewer
 * shows on open.
 */
async function renderBack(
  pdfBytes: Uint8Array,
  targetWidth: number,
): Promise<{ png: string; size: [number, number]; names: string[] }> {
  const loaded = await getDocument({ data: pdfBytes.slice(), ...PDFJS_ASSETS }).promise;
  try {
    const page = await loaded.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: targetWidth / base.width });
    const canvas = stage ?? document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d context for the read-back');
    // A viewer paints white paper behind the sheet; do the same, or a page
    // whose background is a vector rect lands on a transparent checkerboard.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport } as never).promise;

    const config = await loaded.getOptionalContentConfig();
    const names: string[] = [];
    const walk = (nodes: unknown[]): void => {
      for (const node of nodes) {
        if (typeof node === 'string') {
          const group = config.getGroup(node) as { name?: string | null } | null;
          if (group?.name) names.push(group.name);
        } else if (Array.isArray(node)) {
          walk(node);
        }
      }
    };
    const order = config.getOrder() as unknown[] | null;
    if (order) walk(order);

    return {
      png: canvas.toDataURL('image/png').split(',')[1] ?? '',
      size: [canvas.width, canvas.height],
      names,
    };
  } finally {
    await loaded.destroy();
  }
}

async function run(
  opts: { preset?: string; dpi?: number; width?: number } = {},
): Promise<PdfExportTestReport> {
  const presetId = opts.preset ?? 'moody';
  const dpi = opts.dpi ?? 150;
  const checkWidth = opts.width ?? 1600;
  const empty: PdfExportTestReport = {
    ok: false,
    pdfBase64: '',
    pngBase64: '',
    pageSize: { width: 0, height: 0 },
    layerNames: [],
    layers: [],
    bytes: 0,
    exportMs: 0,
    renderedSize: [0, 0],
    readBackNames: [],
  };
  try {
    say(`loading ${SAMPLE_URL}…`);
    const doc = await sampleDocument();
    say(`${doc.layers.length} layers, ${doc.items.length.toLocaleString()} items`);

    const preset = presetById(presetId);
    const project: Project = preset ? applyPreset(doc, preset) : createProject(doc, presetId);
    say(`preset ${presetId} · exporting a layered PDF at ${dpi} dpi…`);

    const t0 = performance.now();
    const report = await exportLayeredPdfReport(doc, project, {
      dpi,
      onProgress: (f) => {
        if (log) log.dataset.progress = f.toFixed(2);
      },
    });
    const exportMs = performance.now() - t0;
    const pdfBytes = new Uint8Array(await report.blob.arrayBuffer());
    say(`wrote ${(report.bytes / 1e6).toFixed(2)} MB in ${(exportMs / 1000).toFixed(1)} s`);

    const back = await renderBack(pdfBytes, checkWidth);
    say(`read back: ${back.names.length} OCGs — ${back.names.join(', ')}`);

    return {
      ok: true,
      pdfBase64: toBase64(pdfBytes),
      pngBase64: back.png,
      pageSize: report.pageSize,
      layerNames: report.layerNames,
      layers: report.layers.map((l) => ({
        name: l.name,
        mode: l.mode,
        on: l.on,
        vectorRuns: l.vectorRuns,
        rasterPixels: l.rasterPixels,
      })),
      bytes: report.bytes,
      exportMs,
      renderedSize: back.size,
      readBackNames: back.names,
    };
  } catch (err) {
    const message = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    say(`FAILED: ${message}`);
    return { ...empty, error: message };
  }
}

declare global {
  interface Window {
    pdfExportTest: { run: typeof run };
  }
}

window.pdfExportTest = { run };
say('ready');
