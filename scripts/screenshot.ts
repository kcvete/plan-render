/**
 * Playwright screenshot + benchmark harness.
 *
 *   npm run screenshot                          # the standard three shots
 *   npm run screenshot -- --preset flat --dpi 150 --out out/flat.png
 *   npm run screenshot -- --bench               # + time a 200 dpi export
 *
 * Boots the Vite dev server, opens the app with `?sample=1` so it loads
 * `samples/tloris.pdf` on its own, and drives everything through the
 * `window.planRender` API declared in `src/main.ts`.
 *
 * With no `--preset` it runs the default suite:
 *   out/demo-moody.png   the Moody preset, exported at `--dpi`
 *   out/demo-flat.png    the Flat preset, same size
 *   out/ui.png           a full-page screenshot of the app chrome
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

interface Args {
  preset: string | null;
  dpi: number;
  out: string | null;
  timeout: number;
  bench: boolean;
  benchDpi: number;
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | null => {
    const i = argv.indexOf(`--${flag}`);
    return i >= 0 && argv[i + 1] ? (argv[i + 1] as string) : null;
  };
  return {
    preset: get('preset'),
    dpi: Number(get('dpi') ?? '96'),
    out: get('out'),
    timeout: Number(get('timeout') ?? '300000'),
    bench: argv.includes('--bench'),
    benchDpi: Number(get('bench-dpi') ?? '200'),
  };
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

async function writeDataUrl(dataUrl: string, outPath: string): Promise<number> {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const bytes = Uint8Array.from(Buffer.from(base64, 'base64'));
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, bytes);
  return bytes.byteLength;
}

/** Apply a preset and write its PNG export. Returns [ms, bytes]. */
async function shootPreset(
  page: Page,
  preset: string,
  dpi: number,
  outPath: string,
): Promise<void> {
  const { dataUrl, applyMs, exportMs, renderMs } = await page.evaluate(
    async ({ preset, dpi }: { preset: string; dpi: number }) => {
      const api = window.planRender;
      const t0 = performance.now();
      await api.applyPreset(preset);
      const applyMs = performance.now() - t0;
      const t1 = performance.now();
      const dataUrl = await api.exportPng(dpi);
      return {
        dataUrl,
        applyMs,
        exportMs: performance.now() - t1,
        renderMs: api.timings.renderMs,
      };
    },
    { preset, dpi },
  );
  const bytes = await writeDataUrl(dataUrl, outPath);
  console.log(
    `  ${preset.padEnd(10)} preview ${renderMs.toFixed(0).padStart(5)} ms` +
      ` · apply ${applyMs.toFixed(0).padStart(5)} ms` +
      ` · export@${dpi} ${exportMs.toFixed(0).padStart(6)} ms` +
      ` · ${(bytes / 1e6).toFixed(1)} MB -> ${outPath.replace(projectRoot + '/', '')}`,
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  let server: ViteDevServer | null = null;
  let browser: Browser | null = null;

  try {
    server = await createServer({
      root: projectRoot,
      // pdf.js' worker is pulled in by URL, and in a git worktree `node_modules`
      // lives outside the Vite root — allow wherever it actually resolved to.
      // Same fix `scripts/engine-test.ts` already carries; without it the app
      // never finishes loading and the harness times out after five minutes.
      server: { port: 0, fs: { allow: [projectRoot, ...nodeModulesRoots()] } },
      logLevel: 'warn',
    });
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    if (!url) throw new Error('vite did not report a local URL');
    console.log(`dev server ${url}`);

    browser = await chromium.launch({
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    });
    const page = await browser.newPage({
      viewport: { width: 1680, height: 1050 },
      deviceScaleFactor: 1,
    });
    page.on('console', (m) => {
      if (m.type() === 'error') console.error(`[page] ${m.text()}`);
    });
    page.on('pageerror', (e) => console.error(`[page] ${e.message}`));

    const t0 = Date.now();
    await page.goto(`${url}?sample=1`, { waitUntil: 'load', timeout: args.timeout });
    await page.waitForFunction(() => window.planRender?.ready === true, undefined, {
      timeout: args.timeout,
    });
    const loadMs = await page.evaluate(() => window.planRender.timings.loadMs);
    const stats = await page.evaluate(() => {
      const d = window.planRender.doc;
      return d
        ? { layers: d.layers.length, items: d.items.length, ms: d.stats.ms }
        : null;
    });
    console.log(
      `loaded in ${Date.now() - t0} ms (pdf parse ${loadMs.toFixed(0)} ms, ` +
        `${stats?.layers ?? 0} layers, ${(stats?.items ?? 0).toLocaleString()} items)`,
    );

    if (args.preset) {
      await shootPreset(
        page,
        args.preset,
        args.dpi,
        resolve(projectRoot, args.out ?? `out/demo-${args.preset}.png`),
      );
    } else {
      await shootPreset(page, 'moody', args.dpi, resolve(projectRoot, 'out/demo-moody.png'));
      await shootPreset(page, 'flat', args.dpi, resolve(projectRoot, 'out/demo-flat.png'));

      // Back to Moody for the UI shot — that is the app's showcase state.
      await page.evaluate(async () => {
        await window.planRender.applyPreset('moody');
      });
      await page.waitForTimeout(400);
      const uiPath = resolve(projectRoot, 'out/ui.png');
      await mkdir(dirname(uiPath), { recursive: true });
      await page.screenshot({ path: uiPath });
      console.log(`  ui         -> out/ui.png`);
    }

    /* --- benchmarks ------------------------------------------------- */

    if (args.bench) {
      const bench = await page.evaluate(async (dpi: number) => {
        const api = window.planRender;
        await api.applyPreset('moody');
        // Preview: three full-quality frames, take the median.
        const frames: number[] = [];
        for (let i = 0; i < 3; i++) frames.push(await api.render());
        const t0 = performance.now();
        const dataUrl = await api.exportPng(dpi);
        const exportMs = performance.now() - t0;
        return {
          frames,
          exportMs,
          bytes: Math.round((dataUrl.length * 3) / 4),
          size: api.timings.exportSize,
        };
      }, args.benchDpi);
      const sorted = [...bench.frames].sort((a, b) => a - b);
      console.log(
        `\nbench (1680×1050 viewport, swiftshader GPU)\n` +
          `  preview frame  ${sorted[1]?.toFixed(0)} ms (median of ${bench.frames.length}: ` +
          `${bench.frames.map((f) => f.toFixed(0)).join(', ')})\n` +
          `  export @${args.benchDpi} dpi  ${(bench.exportMs / 1000).toFixed(1)} s for ` +
          `${bench.size?.[0]}×${bench.size?.[1]} px, ${(bench.bytes / 1e6).toFixed(1)} MB`,
      );
    }
  } finally {
    await browser?.close();
    await server?.close();
  }
}

await main();
