/**
 * Browser-only pdf.js worker + asset wiring.
 *
 * `new Worker(new URL(...), { type: 'module' })` is the form Vite understands:
 * it rewrites the URL in dev and emits a hashed worker chunk in the build, so
 * nothing has to be hand-copied into /public for the worker itself.
 *
 * Font/cmap data *is* copied, by `scripts/copy-pdfjs-assets.ts`
 * (`npm run predev` / `prebuild`), because pdf.js resolves those at runtime
 * from a directory URL that a bundler cannot rewrite.
 */

import { GlobalWorkerOptions } from '#pdfjs';

let configured = false;

export function configurePdfWorker(): void {
  if (configured) return;
  configured = true;
  GlobalWorkerOptions.workerPort = new Worker(
    new URL('pdfjs-dist/build/pdf.worker.mjs', import.meta.url),
    { type: 'module', name: 'pdfjs' },
  );
}

/** Asset directories produced by `scripts/copy-pdfjs-assets.ts`. */
export const PDFJS_ASSETS = {
  standardFontDataUrl: new URL('pdfjs/standard_fonts/', document.baseURI).href,
  cMapUrl: new URL('pdfjs/cmaps/', document.baseURI).href,
};
