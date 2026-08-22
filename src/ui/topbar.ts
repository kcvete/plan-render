/**
 * Top bar — document, preset, import/export.
 *
 * Owns the file input (and the whole-window drag-and-drop target), the preset
 * dropdown, preset JSON import/export, and the PNG export button with its DPI
 * select. Everything that costs real work is handed back to the panel's owner
 * through callbacks; the only thing done in here is `serializeProject` →
 * download, which is pure and cheap.
 */

import { parseProject, retargetProject, serializeProject, type RetargetResult } from '../core/project';
import { exportLayeredPdfReport } from '../export/pdfExport';
import type { Project } from '../types';
import { downloadBlob, el, icon, on } from './dom';
import { presetOptions } from './presets';
import type { ExportDpi, Store } from './store';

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
  const exportJsonBtn = iconButton('download', 'Export preset JSON', () => {
    const project = store.project;
    if (!project) return;
    const name = `${(project.name || 'preset').toLowerCase().replace(/\s+/g, '-')}.json`;
    downloadBlob(
      new Blob([serializeProject(project, store.doc ?? undefined)], { type: 'application/json' }),
      name,
    );
    store.setStatus(`Saved ${name}`);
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
    ),
    el(
      'div',
      { class: 'pr-topbar-group' },
      dpiSelect,
      exportBtn,
      sizeHint,
    ),
    el('div', { class: 'pr-topbar-group' }, pdfDpiSelect, exportPdfBtn),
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
      } else if (event === 'ui') {
        presetSelect.value = state.presetId;
        dpiSelect.value = String(state.dpi);
        updateSizeHint();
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
