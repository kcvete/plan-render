/**
 * Fast visual tuning loop for the Moody preset.
 *
 *   npx tsx scripts/tune.ts [--preset moody] [--out out/tune]
 *
 * Boots the app once, applies the preset, and screenshots the live canvas at
 * fit and at two zoomed-in spots. Much faster than `npm run screenshot` (no
 * full-page export), which is what makes it usable as an edit → look loop.
 */
import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = (name: string, dflt: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? (argv[i + 1] as string) : dflt;
};
const preset = flag('preset', 'moody');
const outDir = resolve(projectRoot, flag('out', 'out/tune'));

async function shot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => window.planRender.render());
  await page.waitForTimeout(250);
  const canvas = page.locator('canvas').first();
  await canvas.screenshot({ path: join(outDir, `${name}.png`) });
  console.log(`  ${name}.png`);
}

async function zoomAt(page: Page, x: number, y: number, ticks: number): Promise<void> {
  await page.mouse.move(x, y);
  for (let i = 0; i < ticks; i++) {
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(500);
}

async function main(): Promise<void> {
  let server: ViteDevServer | null = null;
  let browser: Browser | null = null;
  await mkdir(outDir, { recursive: true });
  try {
    server = await createServer({ root: projectRoot, server: { port: 0 }, logLevel: 'warn' });
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    if (!url) throw new Error('vite did not report a local URL');
    browser = await chromium.launch({
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    });
    const page = await browser.newPage({
      viewport: { width: 1600, height: 1000 },
      deviceScaleFactor: 1,
    });
    page.on('pageerror', (e) => console.error(`[page] ${e.message}`));
    await page.goto(`${url}?sample=1`, { waitUntil: 'load', timeout: 300000 });
    await page.waitForFunction(() => window.planRender?.ready === true, undefined, {
      timeout: 300000,
    });
    await page.evaluate((p) => window.planRender.applyPreset(p), preset);
    await page.waitForTimeout(400);

    await shot(page, 'fit');
    await zoomAt(page, 900, 480, 5);
    await shot(page, 'zoom-a');
    await page.evaluate(() => window.planRender.fit());
    await page.waitForTimeout(400);
    await zoomAt(page, 640, 620, 7);
    await shot(page, 'zoom-b');
  } finally {
    await browser?.close();
    await server?.close();
  }
}

await main();
