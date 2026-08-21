/**
 * Environment-agnostic PDF loading.
 *
 * Worker/asset wiring differs between the browser (see `src/core/pdfWorker.ts`,
 * imported from `main.ts`) and Node (see `scripts/pdfjs-node.ts`), so this
 * module deliberately does none of it — it only takes bytes and hands back a
 * `PlanDocument`.
 */

import { getDocument } from '#pdfjs';
import type { PDFDocumentProxy } from '#pdfjs';
import type { PlanDocument } from '../types';
import { extractPlanDocument, type ExtractOptions } from './pdfLayers';

export interface LoadOptions extends ExtractOptions {
  /** Directory URL holding pdf.js `standard_fonts/`. */
  standardFontDataUrl?: string;
  /** Directory URL holding pdf.js `cmaps/`. */
  cMapUrl?: string;
  password?: string;
}

export async function loadPdf(
  data: ArrayBuffer | Uint8Array,
  options: LoadOptions = {},
): Promise<PDFDocumentProxy> {
  // pdf.js takes ownership of (and detaches) the buffer it is given.
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const task = getDocument({
    data: bytes,
    password: options.password,
    cMapUrl: options.cMapUrl,
    cMapPacked: true,
    standardFontDataUrl: options.standardFontDataUrl,
  });
  return task.promise;
}

export interface LoadedPlan {
  pdf: PDFDocumentProxy;
  doc: PlanDocument;
}

/** Load bytes and extract a page into a {@link PlanDocument}. */
export async function loadPlanDocument(
  data: ArrayBuffer | Uint8Array,
  options: LoadOptions = {},
): Promise<LoadedPlan> {
  const pdf = await loadPdf(data, options);
  const doc = await extractPlanDocument(pdf, options);
  return { pdf, doc };
}
