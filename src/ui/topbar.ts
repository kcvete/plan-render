/**
 * Top bar — document, preset, import/export.
 *
 * Owns the file input (and the whole-window drag-and-drop target), the preset
 * dropdown, preset JSON import/export, the PNG export button with its DPI
 * select, and the DXF export with its scale/units inputs. Everything that costs
 * real work is handed back to the panel's owner through callbacks; the two
 * things done in here are `serializeProject` → download (pure and cheap) and the
 * DXF export, which is self-contained enough to run straight off the store when
 * no `onExportDxf` callback is wired.
 */

import { embedProjectAssets } from '../assets/imported';
import {
  DEFAULT_SCALE_DENOMINATOR,
  parseProject,
  planScale,
  retargetProject,
  serializeProject,
  type RetargetResult,
} from '../core/project';
import type { Project } from '../types';
import { downloadBlob, el, icon, on } from './dom';
import { requestRecentPanel } from './persist';
import { presetOptions } from './presets';
import type { ExportDpi, Store } from './store';

/** What the DXF controls in the top bar resolve to. */
export interface DxfExportRequest {
  /** Plan scale denominator: `500` for M 1:500. */
  scaleDenominator: number;
  units: 'mm' | 'm';
  /** Recover style-hidden linework onto frozen `__hidden` sub-layers. */
  includeHiddenStrokes: boolean;
  /** Resolution of the per-layer rasters, taken from the PNG dpi select. */
  imageDpi: number;
}

/** What "Open PDF" should do with the file the picker returns. */
export interface OpenFileOptions {
  /**
   * Which styling the document opens with: a preset id, or `null` for "no
   * styling at all" — the plan as the file draws it (see `presets.original`).
   * Omitted means the app's default preset.
   */
  preset?: string | null;
}

export interface TopBarCallbacks {
  onOpenFile(file: File, opts?: OpenFileOptions): void;
  onPreset(presetId: string): void;
  onImport(project: Project): void;
  onExportPng(dpi: ExportDpi): void;
  /**
   * A different page of a multi-page PDF was picked (1-based). Optional —
   * without it the page picker stays hidden, because nothing could act on it.
   */
  onPageChange?(page: number): void;
  /** Export every built-in preset at `dpi` as one zip. Optional. */
  onExportAll?(dpi: ExportDpi): void;
  /**
   * Optional override for the layered-PDF export. When it is absent the top bar
   * runs the export itself: unlike the PNG path it needs nothing from the app
   * except the document and the project, both of which are already in the store.
   */
  onExportPdf?(dpi: PdfDpi): void;
  /**
   * Optional: take over the DXF export (progress reporting, worker, …). When it
   * is absent the top bar does the export itself and downloads the zip.
   */
  onExportDxf?(request: DxfExportRequest): void;
}

/**
 * Raster resolution inside the exported PDF. It is a *separate* control from
 * the PNG one because it means something different — the linework goes out as
 * resolution-free vectors either way, and this only sizes the images behind it,
 * so 300 is affordable here in a way it is not for a flat PNG.
 */
export type PdfDpi = 96 | 150 | 200 | 300;

export interface TopBar {
  el: HTMLElement;
  destroy(): void;
}

const DPI_OPTIONS: readonly ExportDpi[] = [72, 150, 200];
const PDF_DPI_OPTIONS: readonly PdfDpi[] = [96, 150, 200, 300];

/** Plan scales a landscape drawing is normally issued at. */
const SCALE_PRESETS: readonly number[] = [1, 100, 200, 250, 500, 1000, 2000, 5000];

/** `1 pt` in mm — page points are paper, and DXF wants real-world units. */
const PT_TO_MM = 25.4 / 72;

export function createTopBar(store: Store, cb: TopBarCallbacks): TopBar {
  const disposers: (() => void)[] = [];

  /* --- open ---------------------------------------------------------- */
  const fileInput = el('input', {
    class: 'pr-hidden-file',
    attrs: { type: 'file', accept: 'application/pdf,.pdf' },
  });
  fileInput.hidden = true;
  /**
   * Which styling the pending file picker should hand back. One `<input>`
   * serves both open buttons; set immediately before `.click()` and read when
   * the browser reports the choice.
   */
  let pendingOpen: OpenFileOptions | undefined;
  disposers.push(
    on(fileInput, 'change', () => {
      const file = fileInput.files?.[0];
      const opts = pendingOpen;
      pendingOpen = undefined;
      if (file) cb.onOpenFile(file, opts);
      fileInput.value = '';
    }),
  );
  const pickFile = (opts?: OpenFileOptions): void => {
    pendingOpen = opts;
    fileInput.click();
  };
  const openBtn = el(
    'button',
    { class: 'pr-btn pr-btn-primary', attrs: { type: 'button' } },
    icon('folder'),
    el('span', { text: 'Open PDF' }),
  );
  disposers.push(on(openBtn, 'click', () => pickFile()));

  /*
   * Sibling of the main button: the same picker, but the document arrives at
   * its source colours instead of under the default preset.
   *
   * This is the escape hatch for a PDF that has no optional-content layers at
   * all. Every preset is written against CAD layer *names*, so on a layer-less
   * file the `'*'` entry ("nothing paints") is the only rule that matches and
   * the sheet comes out blank — which looked like a broken render rather than a
   * wrong choice of preset. `main.ts` also detects that case and falls back on
   * its own, with a banner; this is the deliberate version of the same thing.
   */
  const openRawBtn = el(
    'button',
    {
      class: 'pr-btn pr-btn-icon pr-open-raw',
      attrs: {
        type: 'button',
        title: 'Open a PDF without a preset — the plan exactly as the file draws it',
      },
    },
    el('span', { class: 'pr-btn-text', text: 'No preset' }),
  );
  disposers.push(on(openRawBtn, 'click', () => pickFile({ preset: null })));

  /* --- page picker ---------------------------------------------------- */
  // Only meaningful for a multi-page PDF, so it hides itself for the common
  // single-sheet plan rather than sitting there with one dead option in it.
  const pageSelect = el('select', {
    class: 'pr-select',
    attrs: { title: 'Page of the open PDF. Styles are kept across a page switch.' },
  });
  const pageWrap = el('div', { class: 'pr-topbar-group pr-page-group' }, pageSelect);
  pageWrap.hidden = true;
  disposers.push(on(pageSelect, 'change', () => cb.onPageChange?.(Number(pageSelect.value))));

  /** Rebuild the option list only when the page count actually changed. */
  function updatePageSelect(): void {
    const { pageCount, pageIndex } = store.get();
    const show = cb.onPageChange !== undefined && pageCount > 1;
    pageWrap.hidden = !show;
    if (!show) {
      pageSelect.replaceChildren();
      return;
    }
    if (pageSelect.options.length !== pageCount) {
      pageSelect.replaceChildren();
      for (let i = 1; i <= pageCount; i++) {
        pageSelect.appendChild(el('option', { text: `Page ${i}/${pageCount}`, attrs: { value: i } }));
      }
    }
    pageSelect.value = String(pageIndex);
  }

  const recentBtn = el(
    'button',
    {
      class: 'pr-btn pr-btn-icon',
      attrs: { type: 'button', title: 'Recent files — resume a saved session' },
    },
    clockIcon(),
    el('span', { class: 'pr-btn-text', text: 'Recent' }),
  );
  // The panel that answers this lives in `src/main.ts` (it needs the loader and
  // the session store); the top bar only asks for it.
  disposers.push(on(recentBtn, 'click', () => requestRecentPanel()));

  /* --- undo / redo ---------------------------------------------------- */

  const undoBtn = el(
    'button',
    { class: 'pr-btn pr-btn-icon', attrs: { type: 'button' } },
    arrowIcon('undo'),
  );
  const redoBtn = el(
    'button',
    { class: 'pr-btn pr-btn-icon', attrs: { type: 'button' } },
    arrowIcon('redo'),
  );
  disposers.push(on(undoBtn, 'click', () => store.undo()));
  disposers.push(on(redoBtn, 'click', () => store.redo()));

  /** Reflect the stack: disabled when there is nothing to go back (or forward) to. */
  function syncHistory(): void {
    const h = store.history;
    undoBtn.disabled = !h.canUndo;
    redoBtn.disabled = !h.canRedo;
    undoBtn.title = h.canUndo ? `Undo ${h.undoLabel ?? 'change'} (${MOD}Z)` : `Nothing to undo (${MOD}Z)`;
    redoBtn.title = h.canRedo
      ? `Redo ${h.redoLabel ?? 'change'} (⇧${MOD}Z)`
      : `Nothing to redo (⇧${MOD}Z)`;
  }
  syncHistory();

  /*
   * Shortcuts. Registered here rather than alongside the panel's `f` / `+` / `-`
   * bindings because the buttons and the keys must stay in lockstep, and because
   * this is the only place that already knows the platform modifier.
   *
   * Text fields keep their own native undo — but a range, a checkbox, a colour
   * swatch or a select has none, and after a drag *that* is what holds focus, so
   * those must not swallow Cmd+Z.
   */
  disposers.push(
    on(window, 'keydown', ((ev: KeyboardEvent) => {
      if (!(ev.metaKey || ev.ctrlKey) || ev.altKey) return;
      const key = ev.key.toLowerCase();
      const isUndo = key === 'z' && !ev.shiftKey;
      const isRedo = (key === 'z' && ev.shiftKey) || key === 'y';
      if (!isUndo && !isRedo) return;
      if (isTextEntry(ev.target)) return;
      ev.preventDefault();
      if (isUndo) store.undo();
      else store.redo();
    }) as EventListener),
  );

  /*
   * The gesture brackets the coalescing group: pointer-down holds it open for
   * however long the drag takes (a slow frame must not split one drag into two
   * undo steps), pointer-up closes it, so grabbing the same slider again is a
   * second step.
   *
   * The close is deferred by a tick because `<input type=range>` fires its
   * `change` — the drag's final, non-continuous value — around pointer-up, and
   * sealing first would land that final value in an entry of its own.
   */
  disposers.push(
    on(window, 'pointerdown', (() => store.beginInteraction()) as EventListener, {
      capture: true,
    }),
    on(window, 'pointerup', (() => {
      setTimeout(() => store.sealHistory(), 0);
    }) as EventListener),
    on(window, 'pointercancel', (() => store.sealHistory()) as EventListener),
    // A pointer released outside the window never reports its `pointerup`.
    on(window, 'blur', (() => store.sealHistory()) as EventListener),
  );

  /* --- preset -------------------------------------------------------- */
  const presetSelect = el('select', { class: 'pr-select', attrs: { title: 'Preset' } });
  for (const [id, label] of presetOptions) {
    presetSelect.appendChild(el('option', { text: label, attrs: { value: id } }));
  }
  presetSelect.value = store.get().presetId;
  disposers.push(on(presetSelect, 'change', () => cb.onPreset(presetSelect.value)));

  /* --- preset JSON ---------------------------------------------------- */
  const importInput = el('input', {
    class: 'pr-hidden-file',
    attrs: { type: 'file', accept: 'application/json,.json' },
  });
  importInput.hidden = true;
  disposers.push(
    on(importInput, 'change', () => {
      const file = importInput.files?.[0];
      importInput.value = '';
      if (!file) return;
      void file
        .text()
        .then((text) => {
          const parsed = parseProject(text);
          const doc = store.doc;
          if (!doc) {
            cb.onImport(parsed);
            store.setStatus(`Imported ${file.name} — no document loaded yet`);
            return;
          }
          // Preset JSON is keyed by per-document OCG ids: re-key it onto this
          // document by layer name, and say how much of it actually landed.
          const result = retargetProject(doc, parsed);
          cb.onImport(result.project);
          store.setStatus(`${importSummary(file.name, result)}`);
        })
        .catch((err: unknown) => store.setError(`Import failed: ${String(err)}`));
    }),
  );
  const importBtn = iconButton('upload', 'Import preset JSON', () => importInput.click());

  /*
   * Imported textures / sprite sets are referenced by content hash, which keeps
   * a preset small and lets two projects share one copy in IndexedDB — but a
   * hash means nothing on a machine that has never seen the source PNG. This
   * checkbox inlines those images as data URLs so the file travels on its own;
   * `parseProject` puts them back into IndexedDB on the far side.
   */
  const embedAssets = el('input', { class: 'pr-check', attrs: { type: 'checkbox' } });
  const embedLabel = el(
    'label',
    {
      class: 'pr-checkwrap',
      title: 'Inline imported textures and sprites into the JSON so it opens anywhere',
    },
    embedAssets,
    el('span', { text: 'With images' }),
  );

  const exportJsonBtn = iconButton('download', 'Export preset JSON', () => {
    const project = store.project;
    if (!project) return;
    const name = `${(project.name || 'preset').toLowerCase().replace(/\s+/g, '-')}.json`;
    const save = (payload: Project): void => {
      downloadBlob(
        new Blob([serializeProject(payload, store.doc ?? undefined)], { type: 'application/json' }),
        name,
      );
      store.setStatus(`Saved ${name}`);
    };
    if (!embedAssets.checked) {
      save({ ...project, assets: undefined });
      return;
    }
    store.setStatus('Collecting imported images…');
    void embedProjectAssets(project)
      .then((assets) => {
        const count = assets.textures.length + assets.spriteSets.length;
        save(count > 0 ? { ...project, assets } : { ...project, assets: undefined });
      })
      .catch((err: unknown) => store.setError(`Export failed: ${String(err)}`));
  });

  /* --- PNG export ----------------------------------------------------- */
  const dpiSelect = el('select', { class: 'pr-select', attrs: { title: 'Export resolution' } });
  for (const dpi of DPI_OPTIONS) {
    dpiSelect.appendChild(el('option', { text: `${dpi} dpi`, attrs: { value: dpi } }));
  }
  dpiSelect.value = String(store.get().dpi);
  const sizeHint = el('span', { class: 'pr-size-hint' });
  disposers.push(
    on(dpiSelect, 'change', () => {
      store.setDpi(Number(dpiSelect.value) as ExportDpi);
      updateSizeHint();
    }),
  );
  const exportBtn = el(
    'button',
    { class: 'pr-btn pr-btn-accent', attrs: { type: 'button', title: 'Export PNG (E)' } },
    icon('image'),
    el('span', { text: 'Export PNG' }),
  );
  disposers.push(
    on(exportBtn, 'click', () => cb.onExportPng(Number(dpiSelect.value) as ExportDpi)),
  );
  // Batch export: same dpi, one PNG per built-in preset, in one zip. Secondary
  // styling — it must not compete with the primary Export PNG next to it.
  const exportAllBtn = el(
    'button',
    {
      class: 'pr-btn',
      attrs: {
        type: 'button',
        title: 'Render every built-in preset at this resolution and save them as one zip',
      },
    },
    el('span', { text: 'All presets' }),
  );
  exportAllBtn.hidden = cb.onExportAll === undefined;
  disposers.push(
    on(exportAllBtn, 'click', () => cb.onExportAll?.(Number(dpiSelect.value) as ExportDpi)),
  );

  /* --- layered PDF export --------------------------------------------- */
  const pdfDpiSelect = el('select', {
    class: 'pr-select',
    attrs: { title: 'Resolution of the raster layers inside the PDF' },
  });
  for (const dpi of PDF_DPI_OPTIONS) {
    pdfDpiSelect.appendChild(el('option', { text: `${dpi} dpi`, attrs: { value: dpi } }));
  }
  pdfDpiSelect.value = '150';
  const exportPdfBtn = el(
    'button',
    { class: 'pr-btn', attrs: { type: 'button', title: 'Export a layered, vector PDF' } },
    icon('download'),
    el('span', { text: 'Export PDF' }),
  );
  disposers.push(
    on(exportPdfBtn, 'click', () => {
      const dpi = Number(pdfDpiSelect.value) as PdfDpi;
      if (cb.onExportPdf) {
        cb.onExportPdf(dpi);
        return;
      }
      void runPdfExport(dpi);
    }),
  );

  let pdfBusy = false;

  async function runPdfExport(dpi: PdfDpi): Promise<void> {
    const doc = store.doc;
    const project = store.project;
    if (!doc || !project || pdfBusy) return;
    pdfBusy = true;
    exportPdfBtn.disabled = true;
    store.setBusy(true, 0);
    store.setStatus(`Writing layered PDF at ${dpi} dpi…`);
    const started = performance.now();
    try {
      // Lazy so pdf-lib (431 kB raw / 178 kB gzip) stays out of the initial
      // bundle -- the DXF button below does the same for its writer.
      const { exportLayeredPdfReport } = await import('../export/pdfExport');
      const report = await exportLayeredPdfReport(doc, project, {
        dpi,
        onProgress: (f) => store.setBusy(true, f),
      });
      const name = `${(project.name || 'plan').toLowerCase().replace(/\s+/g, '-')}-${dpi}dpi.pdf`;
      downloadBlob(report.blob, name);
      const vectorLayers = report.layers.filter((l) => l.mode !== 'raster').length;
      store.setStatus(
        `Saved ${name} — ${report.layerNames.length} layers ` +
          `(${vectorLayers} with live vectors), ${(report.bytes / 1e6).toFixed(1)} MB, ` +
          `${((performance.now() - started) / 1000).toFixed(1)} s`,
      );
    } catch (err) {
      store.setError(`PDF export failed: ${String(err)}`);
    } finally {
      pdfBusy = false;
      exportPdfBtn.disabled = false;
      store.setBusy(false);
    }
  }

  function updateSizeHint(): void {
    const doc = store.doc;
    if (!doc) {
      sizeHint.textContent = '';
      return;
    }
    const s = Number(dpiSelect.value) / 72;
    sizeHint.textContent = `${Math.round(doc.pageSize.width * s).toLocaleString()} × ${Math.round(
      doc.pageSize.height * s,
    ).toLocaleString()} px`;
  }

  /* --- plan scale + DXF export ----------------------------------------- */

  /**
   * The plan's scale. Not a DXF setting despite sitting in that group: it is
   * `project.scale`, so it also sets what the printed scale bar says and how
   * long it is drawn. Leaving it write-only into the DXF request was a real
   * defect — one UI state exported a DXF at 1:1000 and a PNG reading "M 1:500".
   */
  const scaleSelect = el('select', {
    class: 'pr-select',
    attrs: {
      title:
        'Plan scale — 1:500 means one paper mm is 500 mm on the ground.\n' +
        'Sets the scale bar on the drawing as well as the DXF.',
    },
  });
  for (const denominator of SCALE_PRESETS) scaleSelect.appendChild(scaleOption(denominator));
  // Until a project says otherwise — `syncScaleSelect` corrects it the moment
  // one arrives, auto-detected value and all.
  scaleSelect.value = String(DEFAULT_SCALE_DENOMINATOR);

  /**
   * A drawing is issued at whatever ratio its author chose, and
   * `detectPlanScale` reads that off the sheet's own "M 1:xxx" label — so the
   * project's scale is not necessarily one of {@link SCALE_PRESETS}. Give it an
   * option of its own rather than leaving the select showing something else.
   */
  function ensureScaleOption(denominator: number): void {
    const options = [...scaleSelect.options];
    if (options.some((o) => Number(o.value) === denominator)) return;
    const after = options.find((o) => Number(o.value) > denominator) ?? null;
    scaleSelect.insertBefore(scaleOption(denominator), after);
  }

  /** Show what the project actually carries — including an auto-detected scale. */
  function syncScaleSelect(): void {
    const project = store.project;
    if (!project) return;
    const denominator = planScale(project).denominator;
    if (Number(scaleSelect.value) === denominator) return;
    ensureScaleOption(denominator);
    scaleSelect.value = String(denominator);
    updateDxfHint();
  }

  const unitsSelect = el('select', {
    class: 'pr-select',
    attrs: { title: 'Drawing units ($INSUNITS)' },
  });
  unitsSelect.appendChild(el('option', { text: 'mm', attrs: { value: 'mm' } }));
  unitsSelect.appendChild(el('option', { text: 'm', attrs: { value: 'm' } }));
  unitsSelect.value = 'm';

  const hiddenCheck = el('input', { class: 'pr-check', attrs: { type: 'checkbox' } });
  const hiddenLabel = el(
    'label',
    {
      class: 'pr-checkwrap',
      attrs: {
        title:
          'Also export linework this style hides (stroke off), on frozen __hidden sub-layers. ' +
          'Much bigger, but the drawing is complete.',
      },
    },
    hiddenCheck,
    el('span', { class: 'pr-inline-label', text: 'linework' }),
  );

  const dxfHint = el('span', { class: 'pr-size-hint' });
  const dxfBtn = el(
    'button',
    {
      class: 'pr-btn',
      attrs: {
        type: 'button',
        title:
          'Export layered DXF (AutoCAD 2018) + rasters, as a zip.\n' +
          // A DXF is a CAD interchange file, not a picture: the receiving
          // draughtsman wants the drawing whole, and a boundary mask baked into
          // the geometry (or into the layer rasters) is not something they can
          // undo. The clip is a presentation choice and stays in the PNG/PDF.
          'Clip to boundary is ignored — the DXF carries the whole drawing.',
      },
    },
    icon('download'),
    el('span', { text: 'Export DXF' }),
  );

  disposers.push(
    on(scaleSelect, 'change', () => {
      // Into the project, not just into the export request: the scale bar and
      // the DXF have to agree about how big the ground is.
      store.setScaleDenominator(Number(scaleSelect.value) || 1);
      updateDxfHint();
    }),
  );
  disposers.push(on(unitsSelect, 'change', updateDxfHint));
  disposers.push(on(dxfBtn, 'click', () => void runDxfExport()));

  /** Ground size of the page at the chosen scale — the fastest way to spot a wrong one. */
  function updateDxfHint(): void {
    const doc = store.doc;
    if (!doc) {
      dxfHint.textContent = '';
      return;
    }
    const perPt = (PT_TO_MM * Number(scaleSelect.value)) / (unitsSelect.value === 'm' ? 1000 : 1);
    const w = doc.pageSize.width * perPt;
    const h = doc.pageSize.height * perPt;
    const digits = w < 100 ? 1 : 0;
    dxfHint.textContent = `${w.toFixed(digits)} × ${h.toFixed(digits)} ${unitsSelect.value}`;
  }

  async function runDxfExport(): Promise<void> {
    const doc = store.doc;
    const project = store.project;
    if (!doc || !project) {
      store.setError('Open a PDF before exporting DXF');
      return;
    }
    const request: DxfExportRequest = {
      // From the project, not the widget: they are kept in step, and the
      // project is what the scale bar in the PNG/PDF was drawn from.
      scaleDenominator: planScale(project).denominator,
      units: unitsSelect.value === 'm' ? 'm' : 'mm',
      includeHiddenStrokes: hiddenCheck.checked,
      imageDpi: Number(dpiSelect.value) || 150,
    };
    if (cb.onExportDxf) {
      cb.onExportDxf(request);
      return;
    }

    // No owner took it: do it here. The module is imported lazily so the DXF
    // writer and fflate stay out of the initial bundle.
    dxfBtn.disabled = true;
    store.setBusy(true, 0);
    store.setStatus('Exporting DXF…');
    try {
      const { exportDxfZip } = await import('../export/dxfExport');
      // `exportDxf` drops `project.clip` itself — see the button's tooltip.
      const { blob, result, filename } = await exportDxfZip(doc, project, {
        ...request,
        onProgress: (fraction) => store.setBusy(true, fraction),
      });
      downloadBlob(blob, filename);
      store.setStatus(
        `Saved ${filename} — ${result.stats.layers} layers, ` +
          `${result.stats.entities.toLocaleString()} entities` +
          (result.images.length > 0 ? `, ${result.images.length} raster(s)` : ''),
      );
    } catch (err) {
      store.setError(`DXF export failed: ${String(err)}`);
    } finally {
      store.setBusy(false);
      dxfBtn.disabled = false;
    }
  }

  /* --- status --------------------------------------------------------- */
  const docLabel = el('span', { class: 'pr-doc-label', text: 'no document' });
  const status = el('span', { class: 'pr-status' });
  const progress = el('div', { class: 'pr-progress' }, el('i'));
  progress.hidden = true;

  const root = el(
    'header',
    { class: 'pr-topbar' },
    el(
      'div',
      { class: 'pr-brand' },
      el('span', { class: 'pr-logo', text: '◳' }),
      el('span', { class: 'pr-title', text: 'Plan Render' }),
    ),
    el('div', { class: 'pr-topbar-group' }, openBtn, openRawBtn, recentBtn, docLabel),
    pageWrap,
    el('div', { class: 'pr-topbar-group pr-history-group' }, undoBtn, redoBtn),
    status,
    el('div', { class: 'pr-spacer' }),
    el(
      'div',
      { class: 'pr-topbar-group' },
      el('label', { class: 'pr-inline-label', text: 'Preset' }),
      presetSelect,
      importBtn,
      exportJsonBtn,
      embedLabel,
    ),
    el(
      'div',
      { class: 'pr-topbar-group' },
      dpiSelect,
      exportBtn,
      exportAllBtn,
      sizeHint,
    ),
    el('div', { class: 'pr-topbar-group' }, pdfDpiSelect, exportPdfBtn),
    el(
      'div',
      { class: 'pr-topbar-group' },
      scaleSelect,
      unitsSelect,
      hiddenLabel,
      dxfBtn,
      dxfHint,
    ),
    progress,
    fileInput,
    importInput,
  );

  disposers.push(
    store.subscribe((state, event) => {
      if (event === 'history') {
        syncHistory();
      } else if (event === 'document') {
        syncHistory();
        const doc = state.doc;
        docLabel.textContent = doc
          ? `${doc.pageSize.width.toFixed(0)} × ${doc.pageSize.height.toFixed(0)} pt · ${doc.layers.length} layers · ${doc.items.length.toLocaleString()} items`
          : 'no document';
        updateSizeHint();
        updateDxfHint();
        updatePageSelect();
      } else if (event === 'project') {
        syncScaleSelect();
      } else if (event === 'ui') {
        presetSelect.value = state.presetId;
        dpiSelect.value = String(state.dpi);
        updateSizeHint();
        updateDxfHint();
        updatePageSelect();
      } else if (event === 'status') {
        status.textContent = state.status;
        status.classList.toggle('is-error', state.statusIsError);
        // The full text, for the third of a long error the bar cannot show.
        status.title = state.statusIsError ? state.status : '';
        progress.hidden = !state.busy;
        const bar = progress.firstElementChild as HTMLElement | null;
        if (bar) {
          const indeterminate = state.progress < 0;
          progress.classList.toggle('is-indeterminate', indeterminate);
          bar.style.width = indeterminate ? '100%' : `${Math.round(state.progress * 100)}%`;
        }
      }
    }),
  );

  return {
    el: root,
    destroy() {
      for (const d of disposers) d();
    },
  };
}

/* ------------------------------------------------------------------ */
/* Small local widgets                                                  */
/* ------------------------------------------------------------------ */

function scaleOption(denominator: number): HTMLOptionElement {
  return el('option', {
    text: denominator === 1 ? '1:1' : `1:${denominator}`,
    attrs: { value: denominator },
  });
}

/** Platform modifier glyph, for the shortcut hints in the button tooltips. */
const MOD =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
    ? '⌘'
    : 'Ctrl+';

function svg(path: string): SVGSVGElement {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  node.setAttribute('viewBox', '0 0 16 16');
  node.setAttribute('width', '16');
  node.setAttribute('height', '16');
  node.setAttribute('fill', 'none');
  node.setAttribute('stroke', 'currentColor');
  node.setAttribute('stroke-width', '1.3');
  node.setAttribute('stroke-linecap', 'round');
  node.setAttribute('stroke-linejoin', 'round');
  node.setAttribute('aria-hidden', 'true');
  node.innerHTML = path;
  return node;
}

/**
 * Undo / redo arrows. Kept local rather than pushed into `dom.ts`'s icon set:
 * they are the only two glyphs this feature adds and nothing else wants them.
 */
function arrowIcon(dir: 'undo' | 'redo'): SVGSVGElement {
  const node =
    dir === 'undo'
      ? svg('<path d="M3 7.5h6.2a3.3 3.3 0 0 1 0 6.6H6.5"/><path d="M5.8 4.6 2.7 7.5l3.1 2.9"/>')
      : svg('<path d="M13 7.5H6.8a3.3 3.3 0 0 0 0 6.6h2.7"/><path d="m10.2 4.6 3.1 2.9-3.1 2.9"/>');
  node.classList.add('pr-history-icon');
  return node;
}

function clockIcon(): SVGSVGElement {
  return svg('<circle cx="8" cy="8" r="5.6"/><path d="M8 4.8V8l2.2 1.6"/>');
}

/**
 * Is `target` a field with its own text-editing undo stack? Those keep Cmd+Z;
 * ranges, checkboxes, colour swatches and selects hand it to the project.
 */
function isTextEntry(target: EventTarget | null): boolean {
  const node = target as HTMLElement | null;
  if (!node) return false;
  if (node.isContentEditable) return true;
  if (node.tagName === 'TEXTAREA') return true;
  if (node.tagName !== 'INPUT') return false;
  const type = (node as HTMLInputElement).type;
  return type === 'text' || type === 'number' || type === 'search' || type === 'url' || type === 'email';
}

function iconButton(name: string, title: string, fn: () => void): HTMLButtonElement {
  const b = el('button', { class: 'pr-btn pr-btn-icon', attrs: { type: 'button', title } }, icon(name));
  on(b, 'click', fn);
  return b;
}

/**
 * What an import actually did. Silence here was the bug: a preset from another
 * PDF used to report a plain "Imported <file>" while every layer quietly fell
 * back to its default style.
 */
function importSummary(fileName: string, r: RetargetResult): string {
  if (r.total === 0) return `Imported ${fileName} — it contains no layer styles`;
  const matched = r.byId + r.byName;
  if (matched === 0) {
    return (
      `Imported ${fileName} — ⚠ none of its ${r.total} layers match this document; ` +
      `every layer is at its default style`
    );
  }
  const how = r.byName > 0 ? ` (${r.byName} matched by name)` : '';
  if (matched < r.total) {
    return `Imported ${fileName} — ${matched}/${r.total} layers applied${how}; ⚠ no match for ${r.unmatched
      .slice(0, 3)
      .join(', ')}${r.unmatched.length > 3 ? '…' : ''}`;
  }
  return `Imported ${fileName} — ${matched} layers applied${how}`;
}
