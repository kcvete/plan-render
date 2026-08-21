/**
 * `createPanel()` — the whole app shell.
 *
 * Layout: top bar, left layer list, centre viewport, right inspector.
 *
 *   ┌──────────────────────────────────────────────┐
 *   │ open · preset · import/export · dpi · export │
 *   ├──────────┬───────────────────────┬───────────┤
 *   │ layers   │       viewport        │ inspector │
 *   └──────────┴───────────────────────┴───────────┘
 *
 * The panel owns **no styling state**: it renders the `Project` it is given and
 * emits a fresh one through `onProjectChange` (coalesced by the store, so a
 * slider drag produces a handful of renders, not hundreds). Everything
 * expensive — loading a PDF, painting the canvas, exporting a PNG — is a
 * callback into the integrator.
 *
 * The contract type is `CreatePanel` from `src/types.ts`; the extra members on
 * {@link PlanPanel} / {@link PlanPanelCallbacks} are additive and optional, so a
 * plain `createPanel(cb)` still satisfies it.
 */

import { applyPreset } from '../core/project';
import type { CreatePanel, Panel, PanelCallbacks, PlanDocument, Project } from '../types';
import { el, on } from './dom';
import { createInspector, type Inspector } from './inspector';
import { createLayerList, type LayerList } from './layerList';
import { presetById, presetOptions } from './presets';
import { createStore, type ExportDpi, type Store } from './store';
import { createTopBar, type TopBar } from './topbar';
import { createViewport, type RenderRequest, type ViewportPanel } from './viewport';
import './styles.css';

export interface PlanPanelCallbacks extends PanelCallbacks {
  /**
   * Paint the preview. Coalesced: at most one call per frame while panning,
   * and debounced (~110 ms) after style edits. `req.preview` marks the cheap
   * pass. Optional — without it the viewport just paints the background colour.
   */
  onRender?(req: RenderRequest): void;
  /** A PDF was chosen or dropped. The panel does not parse PDFs itself. */
  onOpenFile?(file: File): void | Promise<void>;
  /** A built-in preset was picked and applied. */
  onPresetApplied?(presetId: string, project: Project): void;
}

export interface PlanPanel extends Panel {
  readonly store: Store;
  readonly canvas: HTMLCanvasElement;
  /** The current render request, or null when nothing is loaded. */
  renderRequest(preview?: boolean): RenderRequest | null;
  /** Ask for a repaint (e.g. after textures finished generating). */
  invalidate(opts?: { preview?: boolean; immediate?: boolean }): void;
  /** Apply a built-in preset by id and emit the resulting project. */
  applyPresetById(presetId: string): Project | null;
  /** Ids of the built-in presets, in menu order. */
  readonly presetIds: string[];
  setStatus(text: string): void;
  setBusy(busy: boolean, progress?: number): void;
  fit(): void;
}

export function createPlanPanel(cb: PlanPanelCallbacks): PlanPanel {
  const store = createStore();
  const disposers: (() => void)[] = [];

  const viewport = createViewport(store, {
    onRender: cb.onRender ? (req) => cb.onRender?.(req) : undefined,
  });
  const layers: LayerList = createLayerList(store);
  const inspector: Inspector = createInspector(store);

  const topbar: TopBar = createTopBar(store, {
    onOpenFile: (file) => void openFile(file),
    onPreset: (id) => {
      store.setPresetId(id);
      applyPresetById(id);
    },
    onImport: (project) => {
      store.setProject(project, { silent: true });
      cb.onPresetImport(project);
      cb.onProjectChange(project);
      viewport.invalidate({ preview: false, immediate: true });
    },
    onExportPng: (dpi: ExportDpi) => {
      store.setDpi(dpi);
      cb.onExport(dpi);
    },
  });

  const dropOverlay = el('div', { class: 'pr-drop', text: 'Drop a PDF' });
  dropOverlay.hidden = true;

  const root = el(
    'div',
    { class: 'pr-app' },
    topbar.el,
    el('div', { class: 'pr-main' }, layers.el, viewport.el, inspector.el),
    dropOverlay,
  );

  /* --- project plumbing ------------------------------------------------ */

  disposers.push(store.onProject((project) => cb.onProjectChange(project)));

  /* --- file open ------------------------------------------------------- */

  async function openFile(file: File): Promise<void> {
    if (!cb.onOpenFile) {
      store.setStatus('No PDF loader wired');
      return;
    }
    store.setBusy(true);
    store.setStatus(`Opening ${file.name}…`);
    try {
      await cb.onOpenFile(file);
      store.setStatus(file.name);
    } catch (err) {
      store.setStatus(`Failed to open ${file.name}: ${String(err)}`);
    } finally {
      store.setBusy(false);
    }
  }

  /* --- drag and drop ---------------------------------------------------- */

  let dragDepth = 0;
  disposers.push(
    on(root, 'dragenter', (ev) => {
      ev.preventDefault();
      dragDepth++;
      dropOverlay.hidden = false;
    }),
    on(root, 'dragover', (ev) => {
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
    }),
    on(root, 'dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dropOverlay.hidden = true;
    }),
    on(root, 'drop', (ev) => {
      ev.preventDefault();
      dragDepth = 0;
      dropOverlay.hidden = true;
      const file = [...(ev.dataTransfer?.files ?? [])].find(
        (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'),
      );
      if (file) void openFile(file);
      else store.setStatus('That was not a PDF');
    }),
  );

  /* --- shortcuts --------------------------------------------------------- */

  disposers.push(
    on(window, 'keydown', ((ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target && /^(INPUT|SELECT|TEXTAREA)$/.test(target.tagName)) return;
      if (ev.key === 'f' || ev.key === 'F') viewport.fit();
      else if (ev.key === '+' || ev.key === '=') viewport.zoomBy(1.25);
      else if (ev.key === '-') viewport.zoomBy(1 / 1.25);
    }) as EventListener),
  );

  /* --- presets ------------------------------------------------------------ */

  function applyPresetById(presetId: string): Project | null {
    const doc = store.doc;
    const preset = presetById(presetId);
    if (!doc || !preset) return null;
    const project = applyPreset(doc, preset);
    store.setProject(project, { silent: true });
    store.setPresetId(presetId);
    cb.onProjectChange(project);
    cb.onPresetApplied?.(presetId, project);
    viewport.invalidate({ preview: false, immediate: true });
    return project;
  }

  /* --- Panel contract ------------------------------------------------------ */

  const panel: PlanPanel = {
    store,
    canvas: viewport.canvas,
    presetIds: presetOptions.map(([id]) => id),

    mount(target: HTMLElement) {
      target.appendChild(root);
      viewport.invalidate({ preview: true, immediate: true });
    },

    setDocument(doc: PlanDocument) {
      store.setDocument(doc);
    },

    setProject(project: Project) {
      store.setProject(project, { silent: true });
      viewport.invalidate({ preview: false, immediate: true });
    },

    renderRequest(preview = false) {
      return viewport.request(preview);
    },

    invalidate(opts) {
      viewport.invalidate(opts);
    },

    applyPresetById,

    setStatus(text) {
      store.setStatus(text);
    },

    setBusy(busy, progress) {
      store.setBusy(busy, progress ?? -1);
    },

    fit() {
      viewport.fit();
    },

    destroy() {
      for (const d of disposers) d();
      topbar.destroy();
      layers.destroy();
      inspector.destroy();
      viewport.destroy();
      store.destroy();
      root.remove();
    },
  };

  return panel;
}

/** The `src/types.ts` contract entry point. */
export const createPanel: CreatePanel = (cb: PanelCallbacks) =>
  createPlanPanel(cb as PlanPanelCallbacks);

export type { RenderRequest, ViewportPanel };
