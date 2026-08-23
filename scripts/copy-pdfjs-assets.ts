/**
 * Stage runtime static files into `public/` (gitignored).
 *
 *  - pdf.js `standard_fonts/` + `cmaps/`: pdf.js fetches these from a directory
 *    URL at runtime, which no bundler can rewrite, so they must be real files.
 *  - `samples/`: the dev server serves the project root, but a production build
 *    only serves `public/`, so the sample plan is copied in too.
 */
import { cp, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const pdfjsRoot = dirname(require.resolve('pdfjs-dist/package.json'));
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const dest = join(projectRoot, 'public', 'pdfjs');

await mkdir(dest, { recursive: true });
for (const dir of ['standard_fonts', 'cmaps']) {
  await cp(join(pdfjsRoot, dir), join(dest, dir), { recursive: true });
}
console.log(`copied pdf.js standard_fonts + cmaps -> ${dest}`);

const samplesSrc = join(projectRoot, 'samples');
const samplesDest = join(projectRoot, 'public', 'samples');
if (existsSync(samplesSrc)) {
  await cp(samplesSrc, samplesDest, { recursive: true });
  console.log(`copied samples -> ${samplesDest}`);
} else {
  console.log('no samples/ dir — skipping (public builds ship without the sample plan)');
}
