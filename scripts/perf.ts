/**
 * Interactive-performance profile (see PERF.md).
 *
 *   npx tsx scripts/perf.ts            # swiftshader (same GPU as screenshot.ts)
 *   npx tsx scripts/perf.ts --gpu      # the machine's real GPU (headless)
 *
 * Loads the sample with `?sample=1`, applies the Moody preset and measures:
 *   - PDF extraction time
 *   - a full-quality frame, with the renderer's per-layer breakdown
 *   - a simulated slider drag (20 `input` events over ~1 s on the first range
 *     slider of the selected layer): how many frames were painted, how long
 *     the main thread was blocked, and time-to-idle
 *   - a simulated pan (pointer drag, 20 moves) and wheel zoom (10 ticks)
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright';
import { createServer } from 'vite';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const gpu = process.argv.includes('--gpu');
const dprArg = process.argv.indexOf('--dpr');
const dpr = dprArg >= 0 ? Number(process.argv[dprArg + 1]) : 1;

interface Profile {
  prepareMs: number;
  backgroundMs: number;
  layers: { layerId: string; buffered: boolean; paintMs: number; effectsMs: number; compositeMs: number }[];
  overlayMs: number;
  postMs: number;
  totalMs: number;
}

declare global {
  interface Window {
    __frames: number[];
    __meter: boolean;
  }
}

async function idle(page: Page, quietMs = 600, timeout = 60_000): Promise<number> {
  // Resolve once no frame has been painted for `quietMs`.
  return await page.evaluate(
    async ({ quietMs, timeout }) => {
      const t0 = performance.now();
      let last = Number(document.body.dataset.frames ?? '0');
      let lastChange = performance.now();
      while (performance.now() - t0 < timeout) {
        await new Promise((r) => setTimeout(r, 30));
        const f = Number(document.body.dataset.frames ?? '0');
        if (f !== last) {
          last = f;
          lastChange = performance.now();
        } else if (performance.now() - lastChange > quietMs) break;
      }
      return performance.now() - t0 - quietMs;
    },
    { quietMs, timeout },
  );
}

/** Count long main-thread stalls between two points using a busy-poll. */
async function startStallMeter(page: Page): Promise<void> {
  // A string, not a closure: esbuild's keepNames injects `__name` into named
  // inner functions, which does not exist in the page.
  await page.evaluate(`(() => {
    if (window.__meter) return;
    window.__meter = true;
    window.__frames = [];
    let last = performance.now();
    requestAnimationFrame(function tick() {
      const t = performance.now();
      window.__frames.push(t - last);
      last = t;
      requestAnimationFrame(tick);
    });
  })()`);
}

async function readStalls(page: Page): Promise<{ max: number; over100: number; total: number }> {
  return await page.evaluate(() => {
    const gaps = window.__frames ?? [];
    window.__frames = [];
    return {
      max: Math.max(0, ...gaps),
      over100: gaps.filter((g) => g > 100).length,
      total: gaps.reduce((a, b) => a + b, 0),
    };
  });
}

async function main(): Promise<void> {
  const server = await createServer({ root: projectRoot, server: { port: 0 }, logLevel: 'warn' });
  await server.listen();
  const url = server.resolvedUrls?.local[0];
  if (!url) throw new Error('no url');

  const browser = await chromium.launch({
    args: gpu
      ? ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist']
      : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const page = await browser.newPage({ viewport: { width: 1680, height: 1050 }, deviceScaleFactor: dpr });
  page.on('pageerror', (e) => console.error(`[page] ${e.message}`));

  const t0 = Date.now();
  await page.goto(`${url}?sample=1`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.planRender?.ready === true, undefined, { timeout: 300_000 });
  const loadMs = await page.evaluate(() => window.planRender.timings.loadMs);
  console.log(`mode: ${gpu ? 'real GPU (metal)' : 'swiftshader'}, dpr ${dpr}`);
  console.log(`loaded in ${Date.now() - t0} ms, pdf extraction ${loadMs.toFixed(0)} ms`);
  await idle(page);

  /* --- full-quality frame ------------------------------------------ */
  await page.evaluate(() => window.planRender.applyPreset('moody'));
  // Settle before measuring the *warm* frame, twice over.
  //
  // Applying a preset rebuilds the inspector, and until that lands the stage can
  // still change width, which resizes the canvas and correctly invalidates every
  // buffered layer's raster. Separately, an interactive render is allowed to
  // paint with a stale texture/sprite resolution and repaint when the exact one
  // arrives from the asset worker — so the first render or two after a preset
  // change legitimately re-rasterise. Sampling through either reports a cold
  // frame under a warm-frame label; the number this line protects is
  // "same view, same style, caches warm".
  await idle(page);
  for (let i = 0; i < 2; i++) await page.evaluate(() => window.planRender.render());
  await idle(page);
  const frames: number[] = [];
  let profile: Profile | null = null;
  for (let i = 0; i < 3; i++) frames.push(await page.evaluate(() => window.planRender.render()));
  frames.sort((a, b) => a - b);
  // Attributable breakdown: flush after every stage (slower, so timed separately).
  await page.evaluate(() => { window.planRender.profileSync = true; });
  const syncMs = await page.evaluate(() => window.planRender.render());
  profile = (await page.evaluate(() => window.planRender.profile)) as Profile;
  await page.evaluate(() => { window.planRender.profileSync = false; });
  console.log(`\nfull frame (moody, 1680×1050 css @dpr ${dpr}): median ${frames[1].toFixed(0)} ms  [${frames.map((f) => f.toFixed(0)).join(', ')}]`);
  if (profile) {
    console.log(`  breakdown (with per-stage GPU flush, total ${syncMs.toFixed(0)} ms):`);
    console.log(`  prepare ${profile.prepareMs.toFixed(0)}  background ${profile.backgroundMs.toFixed(0)}  overlay ${profile.overlayMs.toFixed(0)}  post ${profile.postMs.toFixed(0)}  tile total ${profile.totalMs.toFixed(0)}`);
    for (const l of profile.layers) {
      console.log(
        `  ${l.layerId.padEnd(30)} ${l.buffered ? 'buf ' : 'direct'} paint ${l.paintMs.toFixed(0).padStart(5)}  effects ${l.effectsMs.toFixed(0).padStart(5)}  composite ${l.compositeMs.toFixed(0).padStart(4)}`,
      );
    }
  }

  /* --- slider drag ------------------------------------------------- */
  // Select the 'območje' layer (drop shadow + texture) so the drag hits a buffered layer.
  const sliderInfo = await page.evaluate(() => {
    const rows = [...document.querySelectorAll<HTMLElement>('.pr-layer-row, [data-layer-id]')];
    const row = rows.find((r) => (r.textContent ?? '').includes('območje'));
    row?.click();
    const range = document.querySelector<HTMLInputElement>('.pr-inspector input.pr-range');
    if (!range) return null;
    return { min: range.min, max: range.max, value: range.value, label: range.closest('.pr-row, .pr-field, label')?.textContent?.slice(0, 40) ?? '' };
  });
  console.log(`\nslider drag on: ${JSON.stringify(sliderInfo)}`);
  const f0 = await page.evaluate(() => Number(document.body.dataset.frames));
  await startStallMeter(page);
  const dragStart = Date.now();
  await page.evaluate(async () => {
    const range = document.querySelector<HTMLInputElement>('.pr-inspector input.pr-range')!;
    const min = Number(range.min);
    const max = Number(range.max);
    for (let i = 0; i <= 20; i++) {
      range.value = String(min + ((max - min) * i) / 20);
      range.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
    }
    range.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const dragWall = Date.now() - dragStart;
  const settle = await idle(page);
  const stalls = await readStalls(page);
  const f1 = await page.evaluate(() => Number(document.body.dataset.frames));
  console.log(`  21 input events meant to span 1000 ms actually took ${dragWall} ms; settled ${settle.toFixed(0)} ms after; frames painted ${f1 - f0}; worst main-thread stall ${stalls.max.toFixed(0)} ms; stalls >100ms: ${stalls.over100}`);

  /* --- pan --------------------------------------------------------- */
  const f2 = await page.evaluate(() => Number(document.body.dataset.frames));
  await startStallMeter(page);
  const panStart = Date.now();
  await page.mouse.move(800, 500);
  await page.mouse.down();
  for (let i = 1; i <= 20; i++) {
    await page.mouse.move(800 + i * 10, 500 + i * 5);
    await page.waitForTimeout(30);
  }
  await page.mouse.up();
  const panWall = Date.now() - panStart;
  const panSettle = await idle(page);
  const panStalls = await readStalls(page);
  const f3 = await page.evaluate(() => Number(document.body.dataset.frames));
  console.log(`\npan (20 moves, ~600 ms): took ${panWall} ms; settled ${panSettle.toFixed(0)} ms after; frames ${f3 - f2}; worst stall ${panStalls.max.toFixed(0)} ms; stalls >100ms: ${panStalls.over100}`);

  /* --- zoom -------------------------------------------------------- */
  const f4 = await page.evaluate(() => Number(document.body.dataset.frames));
  await startStallMeter(page);
  const zoomStart = Date.now();
  for (let i = 0; i < 10; i++) {
    await page.mouse.wheel(0, -60);
    await page.waitForTimeout(40);
  }
  const zoomWall = Date.now() - zoomStart;
  // Time until the crisp frame for the new zoom level lands (textures may be
  // generating off-thread), then let it settle.
  const crispStart = Date.now();
  await page.waitForFunction((f) => Number(document.body.dataset.frames) > f, f4, { timeout: 20_000 }).catch(() => undefined);
  const crispMs = Date.now() - crispStart;
  const firstZoomProfile = (await page.evaluate(() => window.planRender.profile)) as Profile | null;
  if (firstZoomProfile) console.log(`  first frame after zoom: prepare ${firstZoomProfile.prepareMs.toFixed(0)} ms, tile ${firstZoomProfile.totalMs.toFixed(0)} ms`);
  const zoomSettle = await idle(page);
  const zoomStalls = await readStalls(page);
  const f5 = await page.evaluate(() => Number(document.body.dataset.frames));
  console.log(`zoom (10 wheel ticks, ~400 ms): took ${zoomWall} ms; crisp frame ${crispMs} ms after; settled ${zoomSettle.toFixed(0)} ms after that; frames ${f5 - f4}; worst stall ${zoomStalls.max.toFixed(0)} ms; stalls >100ms: ${zoomStalls.over100}`);
  const zp = (await page.evaluate(() => window.planRender.profile)) as Profile | null;
  if (zp) {
    console.log(`  last frame after zoom: prepare ${zp.prepareMs.toFixed(0)} ms, tile ${zp.totalMs.toFixed(0)} ms; layers: ` +
      zp.layers.map((l) => `${l.layerId} ${(l.paintMs + l.effectsMs + l.compositeMs).toFixed(0)}`).join(', '));
  }

  /* --- cold full frame (caches cleared) ------------------------------ */
  await page.evaluate(() => window.planRender.fit());
  await idle(page);
  const cold: number[] = [];
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.planRender.clearCaches());
    cold.push(await page.evaluate(() => window.planRender.render()));
  }
  cold.sort((a, b) => a - b);
  console.log(`\ncold full frame (layer caches cleared first): median ${cold[1].toFixed(0)} ms  [${cold.map((f) => f.toFixed(0)).join(', ')}]`);

  await browser.close();
  await server.close();
}

await main();
