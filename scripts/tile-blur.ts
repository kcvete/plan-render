/**
 * Tiled-vs-single-canvas probe at export resolution.
 *
 *   npm run tile-blur
 *   npm run tile-blur -- --dpi 200 --max-tile 1024 --out out/tile-blur
 *
 * `npm run test:engine` already asserts that a tiled render matches a single-
 * shot one, but it does so at 30 dpi over the whole sheet, where a blur sigma
 * is a couple of pixels and any drift hides inside the antialiasing. This
 * drives the same harness page (`scripts/engine-page.html`) through its second
 * entry point, `window.engineTest.tileBlur()`, which measures a 1200 × 900 pt
 * window at export dpi — twice, once with the preset's blur on and once with
 * every feather and shadow switched off, so the delta is attributable.
 *
 * Findings live in PERF.md under "Tiled vs single-canvas".
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function option(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? (process.argv[i + 1] as string) : fallback;
}

function nodeModulesRoots(): string[] {
  const roots = new Set<string>();
  try {
    const require_ = createRequire(import.meta.url);
    const entry = require_.resolve('pdfjs-dist/build/pdf.mjs');
    const idx = entry.lastIndexOf(`${sep}node_modules${sep}`);
    if (idx >= 0) roots.add(entry.slice(0, idx + `${sep}node_modules`.length));
  } catch {
    /* fall through */
  }
  for (const up of ['..', '../..', '../../..']) roots.add(resolve(projectRoot, up));
  return [...roots];
}

interface Side {
  max: number;
  mean: number;
  over16: number;
  fraction: number;
}

interface TileBlurReport {
  dpi: number;
  region: { x: number; y: number; width: number; height: number };
  width: number;
  height: number;
  maxTile: number;
  withBlur: Side;
  withoutBlur: Side;
  singleMs: number;
  tiledMs: number;
  images: Record<string, string>;
}

async function main(): Promise<void> {
  const dpi = Number(option('dpi', '200'));
  const maxTile = Number(option('max-tile', '1024'));
  const outDir = resolve(projectRoot, option('out', 'out/tile-blur'));
  await mkdir(outDir, { recursive: true });

  let server: ViteDevServer | null = null;
  let browser: Browser | null = null;
  try {
    server = await createServer({
      root: projectRoot,
      server: { port: 0, fs: { allow: [projectRoot, ...nodeModulesRoots()] } },
      logLevel: 'warn',
    });
    await server.listen();
    const base = server.resolvedUrls?.local[0];
    if (!base) throw new Error('vite did not report a local URL');

    browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.on('pageerror', (e) => console.error(`[page] ${e.message}`));
    page.on('console', (m) => {
      const t = m.text();
      if (t.trim()) console.log(`[page] ${t}`);
    });

    await page.goto(`${base}scripts/engine-page.html`, { waitUntil: 'load', timeout: 300_000 });
    await page.waitForFunction(() => typeof window.engineTest?.tileBlur === 'function', undefined, {
      timeout: 300_000,
    });
    const report = (await page.evaluate(
      async ({ dpi, maxTile }: { dpi: number; maxTile: number }) =>
        (await window.engineTest.tileBlur({ dpi, maxTile })) as unknown,
      { dpi, maxTile },
    )) as TileBlurReport;

    for (const [name, dataUrl] of Object.entries(report.images)) {
      const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
      await writeFile(resolve(outDir, `${name}.png`), bytes);
    }

    const line = (label: string, s: Side): string =>
      `  ${label.padEnd(12)} max ${String(s.max).padStart(3)}  ` +
      `mean ${s.mean.toFixed(4)}  over16 ${String(s.over16).padStart(8)}  ` +
      `${(s.fraction * 100).toFixed(4)}% of pixels`;

    const summary =
      `tiled vs single-canvas, ${report.dpi} dpi, ` +
      `${report.width}×${report.height} px window (${report.region.width}×${report.region.height} pt), ` +
      `maxTile ${report.maxTile}\n` +
      `${line('blur on', report.withBlur)}\n` +
      `${line('blur off', report.withoutBlur)}\n` +
      `  single ${report.singleMs.toFixed(0)} ms, tiled ${report.tiledMs.toFixed(0)} ms\n`;
    console.log(`\n${summary}`);
    await writeFile(resolve(outDir, 'report.txt'), summary, 'utf8');
  } finally {
    await browser?.close();
    await server?.close();
  }
}

// `window.engineTest` is declared by `scripts/engine-page.ts`, which is in the
// same program.

await main();
