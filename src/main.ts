/**
 * Plan Render — wiring stub.
 *
 * Everything below the `--- integrator ---` marker is placeholder scaffolding:
 * it loads the sample plan, lists the layers, and paints the raw vector art so
 * that extraction can be verified in a browser today.
 *
 * The integrator replaces the placeholder with:
 *   createPanel()      from src/ui/panel.ts
 *   createRenderer()   from src/engine/renderer.ts
 *   defaultProject()   / presets from src/ui/presets.ts
 *
 * The `window.planRender` API at the bottom is a *contract*, not scaffolding:
 * `scripts/screenshot.ts` drives the app through it, so keep its shape.
 */

import './style.css';
import { loadPlanDocument } from './core/loadPdf';
import { configurePdfWorker, PDFJS_ASSETS } from './core/pdfWorker';
import { drawDevPreview } from './devPreview';
import type { PlanDocument, Project } from './types';

/** Sample shipped with the repo; served from the project root in dev. */
const SAMPLE_URL = 'samples/tloris.pdf';

interface AppState {
  doc: PlanDocument | null;
  project: Project | null;
  hidden: Set<string>;
  scale: number;
  showCircles: boolean;
}

const state: AppState = {
  doc: null,
  project: null,
  hidden: new Set(),
  scale: 0.35,
  showCircles: false,
};

const panel = must<HTMLElement>('#panel');
const canvas = must<HTMLCanvasElement>('#preview');

function must<T extends Element>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`missing element ${selector}`);
  return el;
}

/* ------------------------------------------------------------------ */
/* Loading                                                             */
/* ------------------------------------------------------------------ */

export async function openPdf(source: ArrayBuffer | string): Promise<PlanDocument> {
  configurePdfWorker();
  const bytes =
    typeof source === 'string' ? await (await fetch(source)).arrayBuffer() : source;
  const { doc } = await loadPlanDocument(bytes, PDFJS_ASSETS);
  state.doc = doc;
  state.hidden.clear();
  renderPanel();
  redraw();
  return doc;
}

/* --- integrator: everything from here to `window.planRender` is a stub --- */

function redraw(): void {
  if (!state.doc) return;
  const ms = drawDevPreview(canvas, state.doc, {
    scale: state.scale,
    background: '#3a3a38',
    hidden: state.hidden,
    showCircles: state.showCircles,
  });
  const el = document.querySelector('#stat-draw');
  if (el) el.textContent = `${ms.toFixed(0)} ms`;
  document.body.dataset.ready = 'true';
}

function renderPanel(): void {
  const doc = state.doc;
  if (!doc) return;
  panel.replaceChildren();

  const h = document.createElement('h1');
  h.textContent = 'Plan Render';
  panel.append(h);

  const meta = document.createElement('p');
  meta.className = 'meta';
  meta.innerHTML =
    `${doc.pageSize.width.toFixed(0)}&thinsp;&times;&thinsp;${doc.pageSize.height.toFixed(0)} pt` +
    ` &middot; ${doc.items.length.toLocaleString()} items` +
    ` &middot; <span id="stat-draw">–</span>`;
  panel.append(meta);

  const list = document.createElement('ul');
  list.className = 'layers';
  for (const layer of doc.layers) {
    const li = document.createElement('li');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = !state.hidden.has(layer.id);
    box.addEventListener('change', () => {
      if (box.checked) state.hidden.delete(layer.id);
      else state.hidden.add(layer.id);
      redraw();
    });
    const label = document.createElement('label');
    label.append(box, document.createTextNode(layer.name));
    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = layer.itemCount.toLocaleString();
    li.append(label, count);
    list.append(li);
  }
  panel.append(list);

  const circles = document.createElement('label');
  circles.className = 'toggle';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.addEventListener('change', () => {
    state.showCircles = cb.checked;
    redraw();
  });
  circles.append(cb, document.createTextNode('mark circle-like paths'));
  panel.append(circles);

  const file = document.createElement('input');
  file.type = 'file';
  file.accept = 'application/pdf';
  file.addEventListener('change', () => {
    const f = file.files?.[0];
    if (f) void f.arrayBuffer().then(openPdf);
  });
  panel.append(file);
}

/* ------------------------------------------------------------------ */
/* Automation contract — used by scripts/screenshot.ts                 */
/* ------------------------------------------------------------------ */

export interface PlanRenderApi {
  /** Load a PDF from a URL or raw bytes. Resolves once the preview is drawn. */
  open(source: string | ArrayBuffer): Promise<void>;
  /** Apply a named preset (e.g. `'moody'`). Resolves once redrawn. */
  applyPreset?(name: string): Promise<void>;
  /** Render at `dpi` and return a PNG data URL. */
  exportPng?(dpi: number): Promise<string>;
  /** The extracted document, once loaded. */
  readonly doc: PlanDocument | null;
  readonly project: Project | null;
  /** True once a frame has been painted. */
  readonly ready: boolean;
}

const api: PlanRenderApi = {
  async open(source) {
    await openPdf(source);
  },
  get doc() {
    return state.doc;
  },
  get project() {
    return state.project;
  },
  get ready() {
    return document.body.dataset.ready === 'true';
  },
};

declare global {
  interface Window {
    planRender: PlanRenderApi;
  }
}

window.planRender = api;

void openPdf(SAMPLE_URL).catch((err: unknown) => {
  panel.textContent = `Failed to load ${SAMPLE_URL}: ${String(err)}`;
  console.error(err);
});
