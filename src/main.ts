/**
 * Plan Render — application wiring.
 *
 * This is the integration point where the four modules meet:
 *
 *   src/core    PDF bytes         -> PlanDocument        (loadPlanDocument)
 *   src/ui      PlanDocument      -> Project + controls  (createPlanPanel)
 *   src/engine  Project + doc     -> pixels              (PlanRenderer, exportPng)
 *   src/assets  procedural art    -> textures + sprites  (injected into the engine)
 *
 * Data flow, once:
 *
 *   open(pdf) -> doc -> panel.setDocument(doc) -> applyPresetById('moody')
 *             -> store emits Project -> onRender(req) -> renderer.renderTo(canvas)
 *
 * The `window.planRender` object at the bottom is a contract, not a convenience:
 * `scripts/screenshot.ts` drives the app entirely through it.
 */

import './style.css';
import { loadPlanDocument } from './core/loadPdf';
import { configurePdfWorker, PDFJS_ASSETS } from './core/pdfWorker';
import { createProject, parseProject } from './core/project';
import { getTextureThumbnailData, toCanvas } from './assets';
import { generateTexture } from './assets/textures';
import { generateTreeSprites } from './assets/sprites';
import { exportPngWith, PlanRenderer, setAssetProvider } from './engine';
import { createPlanPanel, setTextureThumbProvider, type RenderRequest } from './ui';
import type { PlanDocument, Project, TextureId } from './types';

/** Sample shipped with the repo. `public/samples` in a build, `/samples` in dev. */
const SAMPLE_URL = 'samples/tloris.pdf';
const DEFAULT_PRESET = 'moody';

/* ------------------------------------------------------------------ */
/* Wire the real procedural art into the engine and the UI swatches     */
/* ------------------------------------------------------------------ */

setAssetProvider({ generateTexture, generateTreeSprites });

setTextureThumbProvider((id: TextureId, size: number) => {
  try {
    const canvas = toCanvas(getTextureThumbnailData(id, size));
    // The inspector wants a `data:` URL synchronously; OffscreenCanvas cannot
    // give one, so fall through to the UI's own painted swatch in that case.
    return canvas instanceof HTMLCanvasElement ? canvas.toDataURL('image/png') : null;
  } catch {
    return null;
  }
});

/* ------------------------------------------------------------------ */
/* App state                                                           */
/* ------------------------------------------------------------------ */

interface Timings {
  /** Milliseconds spent extracting the PDF. */
  loadMs: number;
  /** Milliseconds of the most recent preview frame. */
  renderMs: number;
  /** Milliseconds of the most recent PNG export. */
  exportMs: number;
  /** Pixel dimensions of the most recent export. */
  exportSize: [number, number] | null;
}

let doc: PlanDocument | null = null;
let project: Project | null = null;
let renderer: PlanRenderer | null = null;
/** Aborts the in-flight preview when a newer frame is requested. */
let renderToken = 0;
let exportAbort: AbortController | null = null;
let framesPainted = 0;

const timings: Timings = { loadMs: 0, renderMs: 0, exportMs: 0, exportSize: null };

/* ------------------------------------------------------------------ */
/* Panel                                                               */
/* ------------------------------------------------------------------ */

const panel = createPlanPanel({
  onProjectChange(next) {
    project = next;
    panel.invalidate({ preview: false });
  },

  onPresetImport(next) {
    project = next;
  },

  onPresetApplied(presetId, next) {
    project = next;
    panel.setStatus(`Preset: ${presetId}`);
  },

  onExport(dpi) {
    void runExport(dpi);
  },

  async onOpenFile(file) {
    await openPdf(await file.arrayBuffer(), file.name);
  },

  onRender(req) {
    void paint(req);
  },
});

panel.mount(document.querySelector<HTMLElement>('#app') ?? document.body);

/* ------------------------------------------------------------------ */
/* Loading                                                            */
/* ------------------------------------------------------------------ */

export async function openPdf(
  source: ArrayBuffer | string,
  label = 'document',
): Promise<PlanDocument> {
  configurePdfWorker();
  const t0 = performance.now();
  const bytes =
    typeof source === 'string' ? await (await fetch(source)).arrayBuffer() : source;
  const loaded = await loadPlanDocument(bytes, PDFJS_ASSETS);
  timings.loadMs = performance.now() - t0;

  renderer?.dispose();
  doc = loaded.doc;
  renderer = new PlanRenderer(doc, true);
  framesPainted = 0;
  document.body.dataset.ready = 'false';

  panel.setDocument(doc);
  // `applyPresetById` builds the Project, pushes it into the store and asks for
  // a repaint. If the preset id is unknown we still need *a* project.
  project = panel.applyPresetById(DEFAULT_PRESET) ?? createProject(doc, label);
  panel.setProject(project);
  panel.fit();

  panel.setStatus(
    `${label} · ${doc.pageSize.width.toFixed(0)}×${doc.pageSize.height.toFixed(0)} pt · ` +
      `${doc.layers.length} layers · ${doc.items.length.toLocaleString()} items · ` +
      `parsed in ${timings.loadMs.toFixed(0)} ms`,
  );
  return doc;
}

/* ------------------------------------------------------------------ */
/* Preview                                                             */
/* ------------------------------------------------------------------ */

async function paint(req: RenderRequest): Promise<void> {
  if (!doc || !project || !renderer) return;
  const token = ++renderToken;
  const t0 = performance.now();
  try {
    await renderer.renderTo(req.canvas, project, {
      dpi: req.dpi,
      viewport: req.viewport,
      preview: req.preview,
    });
    if (token !== renderToken) return; // superseded mid-flight
    timings.renderMs = performance.now() - t0;
    framesPainted++;
    document.body.dataset.ready = 'true';
    document.body.dataset.frames = String(framesPainted);
    if (!req.preview) panel.setStatus(`Rendered in ${timings.renderMs.toFixed(0)} ms`);
  } catch (err) {
    console.error(err);
    panel.setStatus(`Render failed: ${String(err)}`);
  }
}

/** Force a full-quality repaint and resolve once the pixels are on screen. */
async function renderNow(): Promise<number> {
  const req = panel.renderRequest(false);
  if (!req) return 0;
  await paint(req);
  return timings.renderMs;
}

/* ------------------------------------------------------------------ */
/* Export                                                              */
/* ------------------------------------------------------------------ */

async function renderPngBlob(dpi: number): Promise<Blob> {
  if (!doc || !project || !renderer) throw new Error('nothing loaded');
  exportAbort?.abort();
  const abort = new AbortController();
  exportAbort = abort;
  const t0 = performance.now();
  panel.setBusy(true, 0);
  try {
    const blob = await exportPngWith(renderer, project, {
      dpi,
      signal: abort.signal,
      onProgress: (f) => panel.setBusy(true, f),
    });
    timings.exportMs = performance.now() - t0;
    timings.exportSize = [
      Math.round((doc.pageSize.width * dpi) / 72),
      Math.round((doc.pageSize.height * dpi) / 72),
    ];
    return blob;
  } finally {
    panel.setBusy(false);
    if (exportAbort === abort) exportAbort = null;
  }
}

async function runExport(dpi: number): Promise<void> {
  try {
    const blob = await renderPngBlob(dpi);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `plan-${dpi}dpi.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    const [w, h] = timings.exportSize ?? [0, 0];
    panel.setStatus(
      `Exported ${w}×${h} px (${dpi} dpi, ${(blob.size / 1e6).toFixed(1)} MB) ` +
        `in ${(timings.exportMs / 1000).toFixed(1)} s`,
    );
  } catch (err) {
    console.error(err);
    panel.setStatus(`Export failed: ${String(err)}`);
  }
}

/* ------------------------------------------------------------------ */
/* Automation contract — used by scripts/screenshot.ts                 */
/* ------------------------------------------------------------------ */

export interface PlanRenderApi {
  /** Load a PDF from a URL or raw bytes. Resolves once the preview is drawn. */
  open(source: string | ArrayBuffer): Promise<void>;
  /** Apply a named preset (e.g. `'moody'`). Resolves once redrawn. */
  applyPreset(name: string): Promise<void>;
  /** Render at `dpi` and return a PNG data URL. */
  exportPng(dpi: number): Promise<string>;
  /** Import a serialized project (preset JSON). */
  importProject(json: string): Promise<void>;
  /** Force a full-quality repaint; resolves with the frame time in ms. */
  render(): Promise<number>;
  /** Fit the page in the viewport. */
  fit(): void;
  /** The extracted document, once loaded. */
  readonly doc: PlanDocument | null;
  readonly project: Project | null;
  /** True once a frame has been painted. */
  readonly ready: boolean;
  /** Load / render / export timings, for the benchmark harness. */
  readonly timings: Timings;
  /** Names of the built-in presets. */
  readonly presetIds: string[];
}

const api: PlanRenderApi = {
  async open(source) {
    await openPdf(source);
    await renderNow();
  },

  async applyPreset(name) {
    const next = panel.applyPresetById(name);
    if (!next) throw new Error(`unknown preset: ${name}`);
    project = next;
    await renderNow();
  },

  async exportPng(dpi) {
    const blob = await renderPngBlob(dpi);
    return await blobToDataUrl(blob);
  },

  async importProject(json) {
    const next = parseProject(json);
    project = next;
    panel.setProject(next);
    await renderNow();
  },

  render: renderNow,

  fit() {
    panel.fit();
  },

  get doc() {
    return doc;
  },
  get project() {
    return project;
  },
  get ready() {
    return document.body.dataset.ready === 'true';
  },
  get timings() {
    return timings;
  },
  get presetIds() {
    return panel.presetIds;
  },
};

async function blobToDataUrl(blob: Blob): Promise<string> {
  const buffer = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < buffer.length; i += CHUNK) {
    binary += String.fromCharCode(...buffer.subarray(i, i + CHUNK));
  }
  return `data:image/png;base64,${btoa(binary)}`;
}

declare global {
  interface Window {
    planRender: PlanRenderApi;
  }
}

window.planRender = api;

/* ------------------------------------------------------------------ */
/* Auto-load the sample                                                */
/* ------------------------------------------------------------------ */

/**
 * `?sample=1` loads `samples/tloris.pdf` on boot — the screenshot harness and
 * day-to-day development both rely on it. In dev it is the default (there is
 * nothing else to look at); a production build starts empty unless asked.
 */
function wantsSample(): boolean {
  const q = new URLSearchParams(location.search).get('sample');
  if (q !== null) return q !== '0' && q !== 'false';
  return import.meta.env.DEV;
}

if (wantsSample()) {
  void openPdf(SAMPLE_URL, 'tloris.pdf').catch((err: unknown) => {
    panel.setStatus(`Failed to load ${SAMPLE_URL}: ${String(err)}`);
    console.error(err);
  });
}
