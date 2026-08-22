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
import { parseProject, retargetProject, serializeProject, type RetargetResult } from '../core/project';
import { exportLayeredPdfReport } from '../export/pdfExport';
import type { Project } from '../types';
import { downloadBlob, el, icon, on } from './dom';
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

export interface TopBarCallbacks {
  onOpenFile(file: File): void;
  onPreset(presetId: string): void;
  onImport(project: Project): void;
  onExportPng(dpi: ExportDpi): void;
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
    class: 'pr-file',
    attrs: { type: 'file', accept: 'application/pdf,.pdf' },
  });
  fileInput.hidden = true;
  disposers.push(
    on(fileInput, 'change', () => {
      const file = fileInput.files?.[0];
      if (file) cb.onOpenFile(file);
      fileInput.value = '';
    }),
  );
  const openBtn = el(
    'button',
    { class: 'pr-btn pr-btn-primary', attrs: { type: 'button' } },
    icon('folder'),
    el('span', { text: 'Open PDF' }),
  );
  disposers.push(on(openBtn, 'click', () => fileInput.click()));

  /* --- preset -------------------------------------------------------- */
  const presetSelect = el('select', { class: 'pr-select', attrs: { title: 'Preset' } });
  for (const [id, label] of presetOptions) {
    presetSelect.appendChild(el('option', { text: label, attrs: { value: id } }));
  }
  presetSelect.value = store.get().presetId;
  disposers.push(on(presetSelect, 'change', () => cb.onPreset(presetSelect.value)));

  /* --- preset JSON ---------------------------------------------------- */
  const importInput = el('input', {
    class: 'pr-file',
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
        .catch((err: unknown) => store.setStatus(`Import failed: ${String(err)}`));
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
      .catch((err: unknown) => store.setStatus(`Export failed: ${String(err)}`));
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
    { class: 'pr-btn pr-btn-accent', attrs: { type: 'button' } },
    icon('image'),
    el('span', { text: 'Export PNG' }),
  );
  disposers.push(
    on(exportBtn, 'click', () => cb.onExportPng(Number(dpiSelect.value) as ExportDpi)),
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
      store.setStatus(`PDF export failed: ${String(err)}`);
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

  /* --- DXF export ------------------------------------------------------ */

  const scaleSelect = el('select', {
    class: 'pr-select',
    attrs: { title: 'Plan scale — 1:500 means one paper mm is 500 mm on the ground' },
  });
  for (const denominator of SCALE_PRESETS) {
    scaleSelect.appendChild(
      el('option', {
        text: denominator === 1 ? '1:1' : `1:${denominator}`,
        attrs: { value: denominator },
      }),
    );
  }
  scaleSelect.value = '500';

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

  disposers.push(on(scaleSelect, 'change', updateDxfHint));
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
      store.setStatus('Open a PDF before exporting DXF');
      return;
    }
    const request: DxfExportRequest = {
      scaleDenominator: Number(scaleSelect.value) || 1,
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
      store.setStatus(`DXF export failed: ${String(err)}`);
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
    el('div', { class: 'pr-topbar-group' }, openBtn, docLabel),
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
      if (event === 'document') {
        const doc = state.doc;
        docLabel.textContent = doc
          ? `${doc.pageSize.width.toFixed(0)} × ${doc.pageSize.height.toFixed(0)} pt · ${doc.layers.length} layers · ${doc.items.length.toLocaleString()} items`
          : 'no document';
        updateSizeHint();
        updateDxfHint();
      } else if (event === 'ui') {
        presetSelect.value = state.presetId;
        dpiSelect.value = String(state.dpi);
        updateSizeHint();
        updateDxfHint();
      } else if (event === 'status') {
        status.textContent = state.status;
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
export function importSummary(fileName: string, r: RetargetResult): string {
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
