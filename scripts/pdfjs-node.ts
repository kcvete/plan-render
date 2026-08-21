/**
 * Node-side pdf.js bootstrap shared by the CLI scripts.
 *
 * In Node, pdf.js needs an explicit `workerSrc` (it spawns a worker_thread) and
 * filesystem URLs for the standard font / CMap data.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GlobalWorkerOptions } from '#pdfjs';

const require = createRequire(import.meta.url);
const pdfjsRoot = dirname(require.resolve('pdfjs-dist/package.json'));

GlobalWorkerOptions.workerSrc = pathToFileURL(
  join(pdfjsRoot, 'legacy', 'build', 'pdf.worker.mjs'),
).href;

export const NODE_PDFJS_ASSETS = {
  standardFontDataUrl: pathToFileURL(join(pdfjsRoot, 'standard_fonts') + '/').href,
  cMapUrl: pathToFileURL(join(pdfjsRoot, 'cmaps') + '/').href,
};
