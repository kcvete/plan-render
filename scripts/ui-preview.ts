/**
 * Screenshot harness for the UI module (`src/ui/demo.html`).
 *
 *   npx tsx scripts/ui-preview.ts            # -> out/ui.png
 *   npx tsx scripts/ui-preview.ts --out x.png --preset blueprint
 *
 * This drives the *panel*, not the renderer: the demo page paints a crude
 * Canvas2D approximation so the shell can be exercised before src/engine lands.
 * `scripts/screenshot.ts` (integrator-owned) remains the real harness.
 */
import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function arg(flag: string, fallback: string): string {
  const i = process.argv.indexOf(`--${flag}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main(): Promise<void> {
  const out = resolve(projectRoot, arg('out', 'out/ui.png'));
  const preset = arg('preset', '');
  await mkdir(dirname(out), { recursive: true });

  let server: ViteDevServer | null = null;
  let browser: Browser | null = null;
  try {
    server = await createServer({ root: projectRoot, server: { port: 0 }, logLevel: 'warn' });
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    if (!url) throw new Error('vite did not report a local URL');

    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    page.on('pageerror', (e) => console.error(`[page] ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') console.error(`[page] ${m.text()}`);
    });

    await page.goto(`${url}src/ui/demo.html`, { waitUntil: 'load', timeout: 120_000 });
    await page.waitForFunction(() => document.body.dataset.uiReady === 'true', undefined, {
      timeout: 180_000,
    });

    if (preset) {
      await page.selectOption('.pr-topbar select.pr-select', preset);
      await page.waitForTimeout(1200);
    }

    // Show off the inspector: select `vegetacija`, open every section.
    const veg = page.locator('.pr-layer', { hasText: 'vegetacija' }).first();
    if (await veg.count()) await veg.click();
    for (let i = 0; i < 8; i++) {
      const closed = page.locator('.pr-section:not(.is-open) .pr-section-head').first();
      if ((await closed.count()) === 0) break;
      await closed.click();
    }
    await page.waitForTimeout(600);

    await page.screenshot({ path: out });
    console.log(`wrote ${out}`);
  } finally {
    await browser?.close();
    await server?.close();
  }
}

await main();
