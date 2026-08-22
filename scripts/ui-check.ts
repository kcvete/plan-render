/**
 * UI acceptance harness — shortcuts, the Original preset, and label placement.
 *
 *   npm run test:ui
 *   npm run test:ui -- --headed --out out/port
 *
 * `scripts/engine-test.ts` covers the pixels; this covers the *chrome* — the
 * things that only exist once the store, the viewport and the top bar are wired
 * together, and that a renderer test therefore cannot see:
 *
 *   - `?preset=original` boots into the unstyled plan, and that plan is not blank
 *   - the layer/visibility/solo/preset/tab/fit/export keys move the store
 *   - `?` opens and closes the cheat sheet
 *   - `Esc` gets focus out of an inspector field (without it every other
 *     shortcut is dead after a slider drag)
 *   - `A` + a click on the plan places a label, a drag moves it, and it reaches
 *     the exported PNG
 *   - the page picker is hidden for a single-page PDF
 *   - "Export all presets" produces one PNG per preset in one zip
 *
 * Exit code is 0 only when every check passes. Screenshots go to `--out` so a
 * failure can be eyeballed.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, rgb } from 'pdf-lib';
import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function option(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? (process.argv[i + 1] as string) : fallback;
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
  for (const up of ['..', '../..', '../../..']) roots.add(resolve(projectRoot, up));
  return [...roots];
}


/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

/**
 * A PDF with `pages` sheets and **no optional-content groups**.
 *
 * Two features need one and the sample cannot provide either: the page picker
 * (tloris.pdf is a single sheet) and the layer-less fallback (it has eleven
 * OCGs). pdf-lib writes no `/OCProperties`, so anything it makes is layer-less
 * by construction — which is exactly the file a user drops on the app when
 * their CAD export lost its layers.
 *
 * Each page gets a different mark so a page switch is visible in the pixels.
 */
async function makeFixture(pages: number): Promise<string> {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    const page = pdf.addPage([600, 400]);
    page.drawRectangle({
      x: 40 + i * 60,
      y: 40,
      width: 220,
      height: 180,
      color: rgb(0.2 + i * 0.3, 0.45, 0.3),
    });
    page.drawRectangle({
      x: 300,
      y: 200 - i * 40,
      width: 240,
      height: 120,
      color: rgb(0.75, 0.6 - i * 0.3, 0.25),
    });
  }
  return await pdf.saveAsBase64();
}

/** Hand raw bytes to the app the way a file drop would. */
async function openBase64(page: Page, base64: string, opts: { preset?: string | null }): Promise<void> {
  await page.evaluate(
    async ({ base64, preset }: { base64: string; preset?: string | null }) => {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      await window.planRender.open(bytes.buffer, { preset });
    },
    { base64, preset: opts.preset },
  );
  await page.waitForTimeout(500);
}

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const checks: Check[] = [];
function add(name: string, ok: boolean, detail = ''): void {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

/** Wait until the app has painted at least one frame. */
async function ready(page: Page, timeout: number): Promise<void> {
  await page.waitForFunction(() => window.planRender?.ready === true, undefined, { timeout });
}

/** A keystroke the app must see: focus the canvas stage first, then settle. */
async function press(page: Page, key: string): Promise<void> {
  await page.keyboard.press(key);
  await page.waitForTimeout(180);
}

async function shot(page: Page, outDir: string, name: string): Promise<void> {
  const path = resolve(outDir, `${name}.png`);
  await mkdir(dirname(path), { recursive: true });
  await page.screenshot({ path });
  console.log(`       -> ${path.slice(projectRoot.length + 1)}`);
}

async function main(): Promise<void> {
  const outDir = resolve(projectRoot, option('out', 'out/port'));
  const timeout = Number(option('timeout', '300000'));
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

    browser = await chromium.launch({
      headless: !flag('headed'),
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    });
    const page = await browser.newPage({
      viewport: { width: 1680, height: 1050 },
      deviceScaleFactor: 1,
      acceptDownloads: true,
    });
    page.on('pageerror', (e) => console.error(`[page] ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') console.error(`[page] ${m.text()}`);
    });

    /* ---- 1. ?preset=original ---------------------------------------- */
    // `?fresh=1` so a session left behind by an earlier run cannot win over
    // the preset the URL asked for.
    await page.goto(`${base}?sample=1&fresh=1&preset=original`, { waitUntil: 'load', timeout });
    await ready(page, timeout);

    const opened = await page.evaluate(() => ({
      preset: window.planRender.project?.name ?? '',
      layers: window.planRender.doc?.layers.length ?? 0,
      pageCount: window.planRender.pageCount,
      pageIndex: window.planRender.pageIndex,
      // "Original" must keep the PDF's own paint: no styled fill, no symbols,
      // no clip, identity grade.
      styledFills: Object.values(window.planRender.project?.styles ?? {}).filter(
        (s: { fill: { mode: string } }) => s.fill.mode !== 'none',
      ).length,
      symbols: Object.values(window.planRender.project?.styles ?? {}).filter(
        (s: { symbols: { mode: string } }) => s.symbols.mode !== 'none',
      ).length,
      clip: window.planRender.project?.clip?.enabled === true,
      post: JSON.stringify(window.planRender.project?.post),
    }));
    add(
      '?preset=original opens the unstyled plan',
      opened.preset.startsWith('Original') &&
        opened.styledFills === 0 &&
        opened.symbols === 0 &&
        !opened.clip &&
        opened.post === '{"exposure":0,"contrast":0,"saturation":0,"temperature":0}',
      `name "${opened.preset}", ${opened.styledFills} styled fills, ${opened.symbols} symbol layers, clip ${opened.clip}`,
    );

    // A blank sheet is the failure this preset exists to make impossible, so
    // measure ink rather than trusting the project shape.
    const originalInk = await page.evaluate(async () => {
      const url = await window.planRender.exportPng(24);
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      if (!ctx) return 0;
      ctx.drawImage(img, 0, 0);
      const { data } = ctx.getImageData(0, 0, c.width, c.height);
      let inked = 0;
      for (let i = 0; i < data.length; i += 4) {
        if ((data[i] as number) < 200 || (data[i + 1] as number) < 200 || (data[i + 2] as number) < 200) inked++;
      }
      return inked / (c.width * c.height);
    });
    add(
      'the Original render is not blank',
      originalInk > 0.01,
      `${(originalInk * 100).toFixed(1)}% of pixels carry ink`,
    );
    await shot(page, outDir, 'original-preset');

    add(
      'the page picker hides for a single-page PDF',
      opened.pageCount === 1 &&
        opened.pageIndex === 1 &&
        (await page.locator('.pr-page-group').isHidden()),
      `pageCount ${opened.pageCount}`,
    );

    /* ---- 2. the shortcut table --------------------------------------- */

    // Presets by digit. `1` is Original, `2` is Moody (menu order).
    await page.locator('.pr-stage').click({ position: { x: 40, y: 40 } });
    await press(page, '2');
    const afterDigit = await page.evaluate(() => window.planRender.project?.name ?? '');
    add('digit key applies the nth preset', afterDigit === 'Moody', `project "${afterDigit}"`);

    // `[` / `]` walk the layer list.
    const selection = await page.evaluate(() => {
      const api = window.planRender as unknown as { doc: { layers: { id: string }[] } | null };
      return api.doc?.layers.length ?? 0;
    });
    const before = await page.locator('.pr-layer.is-selected').first().textContent();
    await press(page, ']');
    const afterNext = await page.locator('.pr-layer.is-selected').first().textContent();
    await press(page, '[');
    const afterPrev = await page.locator('.pr-layer.is-selected').first().textContent();
    add(
      '[ / ] step the layer selection',
      selection > 1 && afterNext !== before && afterPrev === before,
      `${before?.trim()} -> ${afterNext?.trim()} -> ${afterPrev?.trim()}`,
    );

    // `H` hides the selected layer, `⇧H` solos and un-solos.
    const visibleCount = (): Promise<number> =>
      page.evaluate(() => {
        const styles = window.planRender.project?.styles ?? {};
        return Object.values(styles).filter((s: { visible: boolean }) => s.visible).length;
      });
    const v0 = await visibleCount();
    await press(page, 'h');
    const v1 = await visibleCount();
    await press(page, 'h');
    const v2 = await visibleCount();
    add('H toggles the selected layer', v1 === v0 - 1 && v2 === v0, `${v0} -> ${v1} -> ${v2}`);

    await press(page, 'Shift+H');
    const solo = await visibleCount();
    await press(page, 'Shift+H');
    const unsolo = await visibleCount();
    add('⇧H solos and restores', solo === 1 && unsolo === v0, `${v0} -> ${solo} -> ${unsolo}`);

    // Tab flips the inspector tab.
    // `innerText` reflects the stylesheet's `text-transform`, so compare in one
    // case rather than against the literal the code writes.
    const tabOf = async (): Promise<string> =>
      (await page.locator('.pr-panel-right .pr-panel-head h2').innerText()).toLowerCase();
    const tab0 = await tabOf();
    await press(page, 'Tab');
    const tab1 = await tabOf();
    await press(page, 'Tab');
    const tab2 = await tabOf();
    add('Tab switches the Layer / Page tab', tab1 === 'page' && tab2 === tab0, `${tab0} -> ${tab1} -> ${tab2}`);

    // `0` fits the page.
    await page.evaluate(() => window.planRender.fit());
    const fitted = await page.evaluate(
      () => (document.querySelector('.pr-zoom-label') as HTMLElement | null)?.textContent ?? '',
    );
    await page.mouse.move(840, 500);
    await page.mouse.wheel(0, -600);
    await page.waitForTimeout(200);
    const zoomed = await page.evaluate(
      () => (document.querySelector('.pr-zoom-label') as HTMLElement | null)?.textContent ?? '',
    );
    await press(page, '0');
    const refitted = await page.evaluate(
      () => (document.querySelector('.pr-zoom-label') as HTMLElement | null)?.textContent ?? '',
    );
    add('0 fits the page', zoomed !== fitted && refitted === fitted, `${fitted} -> ${zoomed} -> ${refitted}`);

    /* ---- 3. the ? cheat sheet ---------------------------------------- */

    await press(page, 'Shift+Slash');
    const sheetOpen = await page.locator('.pr-shortcuts').count();
    const sheetRows = await page.locator('.pr-shortcuts-row').count();
    await shot(page, outDir, 'cheatsheet');
    await press(page, 'Escape');
    const sheetClosed = await page.locator('.pr-shortcuts').count();
    add(
      '? opens the cheat sheet, Esc closes it',
      sheetOpen === 1 && sheetRows >= 10 && sheetClosed === 0,
      `${sheetRows} rows`,
    );

    /* ---- 4. Esc leaves a focused field -------------------------------- */

    await page.locator('.pr-panel-right input.pr-range').first().focus();
    const focusedBefore = await page.evaluate(() => document.activeElement?.tagName ?? '');
    await press(page, 'Escape');
    const focusedAfter = await page.evaluate(() => document.activeElement?.tagName ?? '');
    add(
      'Esc blurs a focused inspector control',
      focusedBefore === 'INPUT' && focusedAfter !== 'INPUT',
      `${focusedBefore} -> ${focusedAfter}`,
    );

    /* ---- 5. the label tool -------------------------------------------- */

    await page.evaluate(() => window.planRender.fit());
    await page.waitForTimeout(300);
    await press(page, 'a');
    const armed = await page.locator('.pr-stage.is-labelling').count();

    const stageBox = await page.locator('.pr-stage').boundingBox();
    if (!stageBox) throw new Error('no stage');
    const clickX = stageBox.x + stageBox.width * 0.45;
    const clickY = stageBox.y + stageBox.height * 0.45;
    await page.mouse.click(clickX, clickY);
    await page.waitForTimeout(400);

    const placed = await page.evaluate(() => {
      const list = window.planRender.labels as { id: string; x: number; y: number; text: string }[];
      return list.map((l) => ({ id: l.id, x: l.x, y: l.y, text: l.text }));
    });
    add(
      'A + click places a label',
      armed === 1 && placed.length === 1 && placed[0]?.text === 'Label',
      placed.length === 1 ? `at ${placed[0]?.x.toFixed(0)}, ${placed[0]?.y.toFixed(0)} pt` : 'nothing placed',
    );

    // Give it real text through the Page tab, so the screenshot shows something.
    await page.locator('.pr-label-editor input.pr-text').first().fill('Orchard terrace');
    await page.locator('.pr-label-editor input.pr-text').first().press('Enter');
    await page.waitForTimeout(400);

    // Drag it: press just inside its box (the anchor is the run's left edge,
    // so a few px right of where it was placed is over the glyphs) and move.
    const grabX = clickX + 8;
    const grabY = clickY;
    await page.mouse.move(grabX, grabY);
    await page.mouse.down();
    await page.mouse.move(grabX + 120, grabY + 90, { steps: 12 });
    await page.mouse.up();
    await page.waitForTimeout(500);

    const moved = await page.evaluate(() => {
      const list = window.planRender.labels as { x: number; y: number; text: string }[];
      return list[0] ?? null;
    });
    add(
      'a label can be dragged',
      moved !== null &&
        placed[0] !== undefined &&
        Math.hypot(moved.x - placed[0].x, moved.y - placed[0].y) > 5,
      moved ? `moved to ${moved.x.toFixed(0)}, ${moved.y.toFixed(0)} pt` : 'gone',
    );
    add('the label kept its text', moved?.text === 'Orchard terrace', `"${moved?.text}"`);

    // Give it a leader, so the screenshot exercises that path too.
    await page.locator('.pr-label-editor .pr-checkwrap input.pr-check').last().check();
    await page.waitForTimeout(500);
    const withLeader = await page.evaluate(() => {
      const list = window.planRender.labels as { leader: unknown }[];
      return list[0]?.leader !== null;
    });
    add('a leader can be switched on', withLeader);
    await shot(page, outDir, 'label-placed');

    // And it has to survive the export, which is the whole point of putting
    // labels in the annotation system.
    const labelInk = await page.evaluate(async () => {
      const api = window.planRender;
      const count = api.labels.length;
      const withLabel = await api.exportPng(36);
      // The same render with the labels removed, to isolate their contribution.
      const stripped = JSON.parse(JSON.stringify(api.project)) as {
        annotations: { labels: unknown[] };
      };
      stripped.annotations.labels = [];
      await api.importProject(JSON.stringify(stripped));
      const without = await api.exportPng(36);
      return { same: withLabel === without, count };
    });
    add(
      'labels reach the exported PNG',
      labelInk.count === 1 && !labelInk.same,
      `${labelInk.count} label, export ${labelInk.same ? 'unchanged (BAD)' : 'differs'}`,
    );

    /* ---- 6. export all presets ---------------------------------------- */

    const zipName = await (async () => {
      const waitDownload = page.waitForEvent('download', { timeout }).catch(() => null);
      const written = await page.evaluate(async () => window.planRender.exportAllPresets(36));
      const download = await waitDownload;
      return { written, name: download?.suggestedFilename() ?? '' };
    })();
    const presetCount = await page.evaluate(() => window.planRender.presetIds.length);
    add(
      'Export all presets writes one PNG per preset, zipped',
      zipName.written === presetCount && zipName.name.endsWith('.zip'),
      `${zipName.written}/${presetCount} presets -> ${zipName.name || '(no download seen)'}`,
    );

    await shot(page, outDir, 'after-export-all');

    /* ---- 7. a layer-less PDF falls back to Original, with a banner ----- */

    await openBase64(page, await makeFixture(1), { preset: 'moody' });
    const layerless = await page.evaluate(() => ({
      // Core synthesises one `'none'` bucket for untagged content, so a PDF
      // with no optional content reports exactly one layer — and no real OCG.
      layers: (window.planRender.doc?.layers ?? []).filter((l) => l.id !== 'none').length,
      project: window.planRender.project?.name ?? '',
      banner:
        (document.querySelector('.pr-hint-banner') as HTMLElement | null)?.hidden === false,
      bannerText: document.querySelector('.pr-hint-banner span')?.textContent ?? '',
    }));
    add(
      'a layer-less PDF falls back to Original and says so',
      layerless.layers === 0 &&
        layerless.project.startsWith('Original') &&
        layerless.banner &&
        layerless.bannerText.includes('no PDF layers'),
      `${layerless.layers} real OCGs, project "${layerless.project}", banner ${layerless.banner}`,
    );
    // The render must not be blank — that is the failure the banner exists for.
    const fallbackInk = await page.evaluate(async () => {
      const url = await window.planRender.exportPng(72);
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      if (!ctx) return 0;
      ctx.drawImage(img, 0, 0);
      const { data } = ctx.getImageData(0, 0, c.width, c.height);
      let inked = 0;
      for (let i = 0; i < data.length; i += 4) {
        if ((data[i] as number) < 200 || (data[i + 1] as number) < 200 || (data[i + 2] as number) < 200) inked++;
      }
      return inked / (c.width * c.height);
    });
    add(
      'the fallback render is not blank',
      fallbackInk > 0.15,
      `${(fallbackInk * 100).toFixed(1)}% of pixels carry ink`,
    );
    await shot(page, outDir, 'layerless-fallback');

    // And the banner's action still applies the preset that was asked for.
    await page.locator('.pr-hint-banner .pr-btn').click();
    await page.waitForTimeout(600);
    const forced = await page.evaluate(() => ({
      project: window.planRender.project?.name ?? '',
      banner: (document.querySelector('.pr-hint-banner') as HTMLElement | null)?.hidden !== false,
    }));
    add(
      'the banner can force the preset through',
      forced.project === 'Moody' && forced.banner,
      `project "${forced.project}", banner dismissed ${forced.banner}`,
    );

    /* ---- 8. multi-page ------------------------------------------------ */

    await openBase64(page, await makeFixture(3), { preset: null });
    const multi = await page.evaluate(() => ({
      count: window.planRender.pageCount,
      index: window.planRender.pageIndex,
    }));
    const pickerVisible = await page.locator('.pr-page-group').isVisible();
    const options = await page.locator('.pr-page-group option').count();
    add(
      'a multi-page PDF shows a page picker',
      multi.count === 3 && multi.index === 1 && pickerVisible && options === 3,
      `${multi.count} pages, picker ${pickerVisible ? 'shown' : 'hidden'}, ${options} options`,
    );
    await shot(page, outDir, 'multipage-page1');

    // Style the sheet, then switch page: the styling is per *document* and must
    // survive; the view is per page and refits.
    await page.evaluate(() => {
      const api = window.planRender;
      const next = JSON.parse(JSON.stringify(api.project)) as { background: { color: string } };
      next.background.color = '#101820';
      return api.importProject(JSON.stringify(next));
    });
    await page.waitForTimeout(400);

    await page.selectOption('.pr-page-group select', '3');
    await page.waitForTimeout(1500);
    const switched = await page.evaluate(() => ({
      index: window.planRender.pageIndex,
      count: window.planRender.pageCount,
      background: window.planRender.project?.background.color ?? '',
      selectValue:
        (document.querySelector('.pr-page-group select') as HTMLSelectElement | null)?.value ?? '',
    }));
    add(
      'the page picker switches page and keeps the styling',
      switched.index === 3 &&
        switched.count === 3 &&
        switched.background === '#101820' &&
        switched.selectValue === '3',
      `page ${switched.index}/${switched.count}, background ${switched.background}`,
    );
    await shot(page, outDir, 'multipage-page3');

    // An export takes the page that is showing.
    const perPage = await page.evaluate(async () => {
      const api = window.planRender;
      const three = await api.exportPng(36);
      await api.setPage(1);
      const one = await api.exportPng(36);
      return { differ: three !== one, index: api.pageIndex };
    });
    add(
      'exports take the current page',
      perPage.differ && perPage.index === 1,
      `page 3 and page 1 exports ${perPage.differ ? 'differ' : 'are identical (BAD)'}`,
    );
  } finally {
    await browser?.close();
    await server?.close();
  }

  const failed = checks.filter((c) => !c.ok);
  const report = checks.map((c) => `${c.ok ? 'ok  ' : 'FAIL'} ${c.name} — ${c.detail}`).join('\n');
  await writeFile(resolve(outDir, 'report.txt'), `${report}\n`, 'utf8');
  console.log(`\nui: ${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length > 0) process.exitCode = 1;
}

await main();
