/**
 * Playwright screenshot harness.
 *
 *   npm run screenshot                 # -> out/demo.png
 *   npm run screenshot -- --preset moody --dpi 150 --out out/moody.png
 *
 * Boots the Vite dev server, drives the app through the `window.planRender`
 * API declared in `src/main.ts`, and writes a PNG.
 *
 * Until `applyPreset` / `exportPng` exist on that API (they arrive with
 * src/engine + src/ui), the harness falls back to screenshotting the preview
 * canvas, so it stays runnable throughout the build-out.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

interface Args {
  preset: string;
  dpi: number;
  out: string;
  timeout: number;
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string, fallback: string): string => {
    const i = argv.indexOf(`--${flag}`);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  return {
    preset: get('preset', 'moody'),
    dpi: Number(get('dpi', '96')),
    out: get('out', 'out/demo.png'),
    timeout: Number(get('timeout', '180000')),
  };
}

// `window.planRender` is typed by the `declare global` block in src/main.ts.

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const outPath = resolve(projectRoot, args.out);
  await mkdir(dirname(outPath), { recursive: true });

  let server: ViteDevServer | null = null;
  let browser: Browser | null = null;

  try {
    server = await createServer({ root: projectRoot, server: { port: 0 }, logLevel: 'warn' });
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    if (!url) throw new Error('vite did not report a local URL');
    console.log(`dev server ${url}`);

    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
    page.on('console', (m) => {
      if (m.type() === 'error') console.error(`[page] ${m.text()}`);
    });
    page.on('pageerror', (e) => console.error(`[page] ${e.message}`));

    await page.goto(url, { waitUntil: 'load', timeout: args.timeout });
    await page.waitForFunction(() => window.planRender?.ready === true, undefined, {
      timeout: args.timeout,
    });

    const applied = await page.evaluate(async (preset: string) => {
      const api = window.planRender;
      if (typeof api.applyPreset !== 'function') return false;
      await api.applyPreset(preset);
      return true;
    }, args.preset);
    if (!applied) {
      console.warn(`planRender.applyPreset() not implemented yet — capturing the raw preview`);
    }

    const dataUrl = await page.evaluate(async (dpi: number) => {
      const api = window.planRender;
      if (typeof api.exportPng === 'function') return api.exportPng(dpi);
      return null;
    }, args.dpi);

    if (dataUrl) {
      const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      await writeFile(outPath, Uint8Array.from(Buffer.from(base64, 'base64')));
    } else {
      const canvas = page.locator('#preview');
      await canvas.screenshot({ path: outPath });
    }
    console.log(`wrote ${outPath}`);
  } finally {
    await browser?.close();
    await server?.close();
  }
}

await main();
