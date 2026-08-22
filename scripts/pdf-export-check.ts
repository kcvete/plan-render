/**
 * Layered-PDF export check.
 *
 *   npx tsx scripts/pdf-export-check.ts
 *   npx tsx scripts/pdf-export-check.ts --preset flat --dpi 200
 *
 * Two halves:
 *
 *  1. **Browser** — boots the Vite dev server, opens `scripts/pdf-export-page.html`
 *     in Chromium and has it export `samples/tloris.pdf` through
 *     `exportLayeredPdf()`. The bytes come back to Node as `out/export.pdf`, and
 *     the same page re-opens them with pdf.js and rasterises page 1 to
 *     `out/export-check.png` — a picture of the *exported file*, not of the
 *     renderer that fed it.
 *  2. **Node** — re-opens both the source and the export with pdf.js (via
 *     `scripts/pdfjs-node.ts`) and asserts that the optional-content group names
 *     round-trip and the page size is unchanged.
 *
 * Exits non-zero if any assertion fails.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { getDocument } from '#pdfjs';
import { NODE_PDFJS_ASSETS } from './pdfjs-node';
import { ANNOTATION_LAYER_NAME } from '../src/export/pdfExport';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

interface PdfExportTestReport {
  ok: boolean;
  error?: string;
  pdfBase64: string;
  pngBase64: string;
  pageSize: { width: number; height: number };
  layerNames: string[];
  layers: { name: string; mode: string; on: boolean; vectorRuns: number; rasterPixels: number }[];
  bytes: number;
  exportMs: number;
  renderedSize: [number, number];
  readBackNames: string[];
}

function option(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/** Directories Vite must be allowed to serve so `pdf.worker.mjs` resolves. */
function nodeModulesRoots(): string[] {
  const roots = new Set<string>();
  try {
    const require_ = createRequire(import.meta.url);
    const entry = require_.resolve('pdfjs-dist/build/pdf.mjs');
    const idx = entry.lastIndexOf(`${sep}node_modules${sep}`);
    if (idx >= 0) roots.add(entry.slice(0, idx + `${sep}node_modules`.length));
  } catch {
    /* fall through to the ancestor walk */
  }
  // A worktree at `<repo>/.claude/worktrees/<name>` shares `<repo>/node_modules`.
  for (const up of ['..', '../..', '../../..']) roots.add(resolve(projectRoot, up));
  return [...roots];
}

/* ------------------------------------------------------------------ */
/* Node-side pdf.js inspection                                         */
/* ------------------------------------------------------------------ */

interface PdfFacts {
  pageSize: { width: number; height: number };
  /** OCG names in `/OCProperties /D /Order`. */
  ocgNames: string[];
}

async function inspect(bytes: Uint8Array): Promise<PdfFacts> {
  const pdf = await getDocument({ data: bytes, ...NODE_PDFJS_ASSETS }).promise;
  try {
    const page = await pdf.getPage(1);
    const viewport = page.getViewport({ scale: 1 });
    const config = await pdf.getOptionalContentConfig();
    const names: string[] = [];
    const walk = (nodes: unknown[]): void => {
      for (const node of nodes) {
        if (typeof node === 'string') {
          const group = config.getGroup(node) as { name?: string | null } | null;
          if (group?.name) names.push(group.name);
        } else if (Array.isArray(node)) {
          walk(node);
        }
      }
    };
    const order = config.getOrder() as unknown[] | null;
    if (order) walk(order);
    return { pageSize: { width: viewport.width, height: viewport.height }, ocgNames: names };
  } finally {
    await pdf.destroy();
  }
}

/* ------------------------------------------------------------------ */

const failures: string[] = [];

function check(label: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(label);
}

async function main(): Promise<void> {
  const preset = option('preset', 'moody');
  const dpi = Number(option('dpi', '150'));
  const timeout = Number(option('timeout', '600000'));
  const width = Number(option('width', '1600'));
  const outDir = resolve(projectRoot, option('out', 'out'));
  await mkdir(outDir, { recursive: true });

  let server: ViteDevServer | null = null;
  let browser: Browser | null = null;
  let result: PdfExportTestReport;

  try {
    server = await createServer({
      root: projectRoot,
      server: { port: 0, fs: { allow: [projectRoot, ...nodeModulesRoots()] } },
      logLevel: 'warn',
    });
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    if (!url) throw new Error('vite did not report a local URL');
    console.log(`dev server ${url}`);

    browser = await chromium.launch({
      headless: !flag('headed'),
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    });
    const page = await browser.newPage({
      viewport: { width: 1400, height: 900 },
      deviceScaleFactor: 1,
    });
    page.on('console', (m) => {
      if (m.type() === 'error') console.error(`[page] ${m.text()}`);
    });
    page.on('pageerror', (e) => console.error(`[page] ${e.message}`));

    await page.goto(`${url}scripts/pdf-export-page.html`, {
      waitUntil: 'load',
      timeout,
    });
    await page.waitForFunction(
      () =>
        typeof (window as unknown as { pdfExportTest?: { run?: unknown } }).pdfExportTest?.run ===
        'function',
      undefined,
      { timeout },
    );

    result = (await page.evaluate(
      async (args: { preset: string; dpi: number; width: number }) =>
        await (
          window as unknown as {
            pdfExportTest: {
              run(o: { preset: string; dpi: number; width: number }): Promise<unknown>;
            };
          }
        ).pdfExportTest.run(args),
      { preset, dpi, width },
    )) as PdfExportTestReport;
  } finally {
    await browser?.close();
    await server?.close();
  }

  if (!result.ok) {
    console.error(`export failed in the browser:\n${result.error ?? 'unknown error'}`);
    process.exitCode = 1;
    return;
  }

  /* --- artefacts ---------------------------------------------------- */
  const pdfPath = join(outDir, 'export.pdf');
  const pngPath = join(outDir, 'export-check.png');
  const pdfBytes = Uint8Array.from(Buffer.from(result.pdfBase64, 'base64'));
  await writeFile(pdfPath, pdfBytes);
  await writeFile(pngPath, Uint8Array.from(Buffer.from(result.pngBase64, 'base64')));

  console.log(
    `\nexported ${preset} @ ${dpi} dpi in ${(result.exportMs / 1000).toFixed(1)} s → ` +
      `out/export.pdf (${(result.bytes / 1e6).toFixed(2)} MB)\n` +
      `rendered back → out/export-check.png (${result.renderedSize[0]}×${result.renderedSize[1]})\n`,
  );
  console.log('  layer                          mode     on    vector runs   raster');
  for (const l of result.layers) {
    console.log(
      `  ${l.name.padEnd(30)} ${l.mode.padEnd(8)} ${(l.on ? 'yes' : 'no').padEnd(5)} ` +
        `${String(l.vectorRuns).padStart(11)}   ${(l.rasterPixels / 1e6).toFixed(2)} Mpx`,
    );
  }

  /* --- assertions ---------------------------------------------------- */
  const sourceBytes = new Uint8Array(await readFile(resolve(projectRoot, 'samples/tloris.pdf')));
  const source = await inspect(sourceBytes);
  const exported = await inspect(pdfBytes);

  console.log('\nassertions (pdf.js, in Node)');
  check(
    'page size matches the source',
    Math.abs(exported.pageSize.width - source.pageSize.width) < 0.5 &&
      Math.abs(exported.pageSize.height - source.pageSize.height) < 0.5,
    `${exported.pageSize.width.toFixed(0)}×${exported.pageSize.height.toFixed(0)} pt vs ` +
      `${source.pageSize.width.toFixed(0)}×${source.pageSize.height.toFixed(0)} pt`,
  );
  // The export adds one OCG the source never had: `Annotations`, which carries
  // the north arrow, scale bar and legend the project asked for. Every *other*
  // group has to be one of the drawing's own.
  const annotationNames = exported.ocgNames.filter((n) => n === ANNOTATION_LAYER_NAME);
  const drawingNames = exported.ocgNames.filter((n) => n !== ANNOTATION_LAYER_NAME);
  check(
    'OCG count matches',
    drawingNames.length === source.ocgNames.length,
    `${drawingNames.length} vs ${source.ocgNames.length}` +
      (annotationNames.length ? ` (+${annotationNames.length} annotations)` : ''),
  );
  const sortedSource = JSON.stringify([...source.ocgNames].sort());
  const sortedExport = JSON.stringify([...exported.ocgNames].sort());
  check(
    'OCG names equal the input’s',
    JSON.stringify([...drawingNames].sort()) === sortedSource,
    exported.ocgNames.join(', '),
  );
  check(
    'the browser read the same names back',
    JSON.stringify([...result.readBackNames].sort()) === sortedExport,
  );
  check(
    'the exporter reported the names it wrote',
    JSON.stringify([...result.layerNames].sort()) === sortedExport,
  );
  const vectorLayers = result.layers.filter((l) => l.vectorRuns > 0);
  check(
    'layers kept live vector linework',
    vectorLayers.length > 0,
    vectorLayers.map((l) => `${l.name} (${l.vectorRuns} runs)`).join(', '),
  );

  console.log(
    `\nsource /Order: ${source.ocgNames.join(', ')}` +
      `\nexport /Order: ${exported.ocgNames.join(', ')}`,
  );

  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed: ${failures.join('; ')}`);
    process.exitCode = 1;
  } else {
    console.log('\nall checks passed');
  }
}

await main();
