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
  /** Total pages in the PDF — `pdf.numPages`, mirrored for convenience. */
  pageCount: number;
  /** 1-based page `doc` was extracted from, after clamping. */
  pageIndex: number;
}

/**
 * Load bytes and extract a page into a {@link PlanDocument}.
 *
 * Pass `{ pageNumber }` (1-based) to extract something other than the first
 * page. The result reports `pageCount` so a caller can offer a page picker, and
 * an out-of-range request is clamped to the document rather than throwing —
 * `{ pageNumber: 99 }` on a two-page PDF gives page 2, which is what a stale
 * `?page=` or a restored session should do.
 */
export async function loadPlanDocument(
  data: ArrayBuffer | Uint8Array,
  options: LoadOptions = {},
): Promise<LoadedPlan> {
  const pdf = await loadPdf(data, options);
  const pageCount = pdf.numPages;
  const pageIndex = clampPage(options.pageNumber ?? 1, pageCount);
  const doc = await extractPlanDocument(pdf, { ...options, pageNumber: pageIndex });
  return { pdf, doc, pageCount, pageIndex };
}

/** 1-based, integral, inside `[1, pageCount]`. */
function clampPage(page: number, pageCount: number): number {
  if (!Number.isFinite(page)) return 1;
  return Math.min(Math.max(1, Math.round(page)), Math.max(1, pageCount));
}
