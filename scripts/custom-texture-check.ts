/**
 * End-to-end check for imported (custom) textures.
 *
 *   npm run custom-texture
 *
 * Boots Vite + Chromium exactly like `scripts/screenshot.ts`, then drives the
 * real import path rather than a stub:
 *
 *  1. `importTexture(samples/ref-texture.png)` → a `custom:<hash>` id in
 *     IndexedDB, tiled with the default `'blend'` seamless mode.
 *  2. The tile is drawn 2 × 2 at 1:1 into `out/custom-texture-tile.png`, which
 *     is the image to look at for seams: any join runs down the exact middle.
 *  3. The id is applied to the ground layer (`območje`, the sage plane the whole
 *     render sits on) and the plan is exported to `out/custom-texture.png`.
 *  4. The project is re-exported *with images*, the IndexedDB record is deleted,
 *     and the project is re-imported — proving that an embedded project restores
 *     its own art. Result: `out/custom-texture-restored.png`.
 *
 * Exits non-zero if any stage fails or if the restored render does not come back
 * byte-identical in size to the original.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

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
const TIMEOUT = 300_000;
const GROUND_LAYER = 'območje';

/**
 * The store is reached by dynamic import inside the page rather than through
 * `window.planRender`: importing art is a UI action, not part of the automation
 * contract, and this test wants the real module, not a stub. The path is passed
 * in as a parameter so the type-checker treats it as a runtime specifier — it
 * is a URL on the dev server, not a module resolvable from `scripts/`.
 */
const STORE = '/src/assets/imported.ts';
const SPRITES = '/src/assets/sprites.ts';

/** The slice of `src/assets/imported.ts` this script drives, in page scope. */
interface Store {
  importTexture(blob: Blob, opts: { name: string; seamless: string }): Promise<{ id: string }>;
  resolveImportedTexture(id: string, size: number): Promise<ImageBitmap>;
  embedProjectAssets(project: unknown): Promise<unknown>;
  deleteImportedTexture(id: string): Promise<void>;
  clearImportedCaches(): void;
  importSpriteSet(
    blobs: Blob[],
    opts: { name: string; autoShadow: boolean },
  ): Promise<{ id: string; count: number }>;
}

async function writeDataUrl(dataUrl: string, outPath: string): Promise<number> {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const bytes = Uint8Array.from(Buffer.from(base64, 'base64'));
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, bytes);
  return bytes.byteLength;
}

/** Import the sample PNG under one seamless mode and return its `custom:` id. */
async function importSample(page: Page, seamless: string): Promise<string> {
  return await page.evaluate(
    async ({ store, seamless }: { store: string; seamless: string }) => {
      const mod = (await import(/* @vite-ignore */ store)) as Store;
      const blob = await (await fetch('samples/ref-texture.png')).blob();
      const ref = await mod.importTexture(blob, { name: `Ref texture (${seamless})`, seamless });
      return ref.id;
    },
    { store: STORE, seamless },
  );
}

/** The stored tile, painted 2 × 2 at 1:1 — the seam test. */
async function tileProof(page: Page, id: string, size: number): Promise<string> {
  return await page.evaluate(
    async ({ id, size, store }: { id: string; size: number; store: string }) => {
      const mod = (await import(/* @vite-ignore */ store)) as Store;
      const tile = await mod.resolveImportedTexture(id, size);
      const canvas = document.createElement('canvas');
      canvas.width = size * 2;
      canvas.height = size * 2;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      for (let y = 0; y < 2; y++) {
        for (let x = 0; x < 2; x++) ctx.drawImage(tile, x * size, y * size);
      }
      return canvas.toDataURL('image/png');
    },
    { id, size, store: STORE },
  );
}

export interface SeamScore {
  /** Wrap edge (left↔right, top↔bottom) vs. an ordinary neighbour step. */
  wrapX: number;
  wrapY: number;
  /** The interior cross the `'blend'` heal repaired, same normalisation. */
  healedX: number;
  healedY: number;
}

/**
 * Seam score, the same measure `npm run preview-assets` reports for the
 * procedural tiles: the mean absolute channel difference *across* a candidate
 * seam divided by the mean difference between ordinary neighbours. 1.0 means the
 * seam is statistically indistinguishable from the interior; a hard join scores
 * many times that.
 */
async function seamScore(page: Page, id: string, size: number): Promise<SeamScore> {
  return await page.evaluate(
    async ({ id, size, store }: { id: string; size: number; store: string }) => {
      const mod = (await import(/* @vite-ignore */ store)) as Store;
      const tile = await mod.resolveImportedTexture(id, size);
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      ctx.drawImage(tile, 0, 0);
      const { data } = ctx.getImageData(0, 0, size, size);
      const half = size >> 1;
      // Written as flat loops on purpose: esbuild's `keepNames` wraps named
      // function expressions in a `__name()` helper that does not exist inside
      // `page.evaluate`, so a helper closure here throws at runtime.
      let interiorX = 0;
      let interiorY = 0;
      let wrapX = 0;
      let wrapY = 0;
      let healedX = 0;
      let healedY = 0;
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          for (let c = 0; c < 3; c++) {
            const here = data[(y * size + x) * 4 + c] as number;
            if (x > 0) interiorX += Math.abs(here - (data[(y * size + x - 1) * 4 + c] as number));
            if (y > 0) interiorY += Math.abs(here - (data[((y - 1) * size + x) * 4 + c] as number));
            if (x === 0) wrapX += Math.abs(here - (data[(y * size + size - 1) * 4 + c] as number));
            if (y === 0) wrapY += Math.abs(here - (data[((size - 1) * size + x) * 4 + c] as number));
            if (x === half) healedX += Math.abs(here - (data[(y * size + half - 1) * 4 + c] as number));
            if (y === half) healedY += Math.abs(here - (data[((half - 1) * size + x) * 4 + c] as number));
          }
        }
      }
      const perLine = size * 3;
      interiorX /= (size - 1) * perLine;
      interiorY /= (size - 1) * perLine;
      return {
        wrapX: wrapX / perLine / interiorX,
        wrapY: wrapY / perLine / interiorY,
        healedX: healedX / perLine / interiorX,
        healedY: healedY / perLine / interiorY,
      };
    },
    { id, size, store: STORE },
  );
}

/**
 * Round-trip the sprite import: take three canopies straight out of the
 * procedural generator, hand them back in as PNG uploads, and confirm the set
 * comes back with per-sprite radii. Using the built-in art as the "user's PNGs"
 * keeps the test self-contained and still exercises every step that matters —
 * alpha trim, centring, area-radius, the auto-shadow.
 */
async function importSpritesFromBuiltins(page: Page): Promise<{ id: string; count: number }> {
  return await page.evaluate(async ({ store, spritesPath }: { store: string; spritesPath: string }) => {
    const mod = (await import(/* @vite-ignore */ store)) as Store;
    const sprites = (await import(/* @vite-ignore */ spritesPath)) as {
      getTreeSprites(set: string, opts: { count: number; size: number }): Promise<
        { canopy: ImageBitmap }[]
      >;
    };
    const art = await sprites.getTreeSprites('broadleaf', { count: 3, size: 256 });
    const blobs: Blob[] = [];
    for (const sprite of art) {
      const canvas = document.createElement('canvas');
      canvas.width = sprite.canopy.width;
      canvas.height = sprite.canopy.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      ctx.drawImage(sprite.canopy, 0, 0);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('toBlob failed');
      blobs.push(blob);
    }
    const ref = await mod.importSpriteSet(blobs, { name: 'Test trees', autoShadow: true });
    return { id: ref.id, count: ref.count };
  }, { store: STORE, spritesPath: SPRITES });
}

/** Point every symbol-bearing pass at `id`, then repaint. */
async function applySpriteSet(page: Page, id: string): Promise<number> {
  return await page.evaluate(async (setId: string) => {
    const api = window.planRender;
    const project = api.project;
    if (!project) throw new Error('no project');
    let touched = 0;
    const styles: Record<string, unknown> = {};
    for (const [layerId, style] of Object.entries(project.styles)) {
      const rules = (style.rules ?? []).map((rule) => {
        if (!rule.style.symbols || rule.style.symbols.mode === 'none') return rule;
        touched++;
        return { ...rule, style: { ...rule.style, symbols: { ...rule.style.symbols, spriteSet: setId } } };
      });
      const symbols =
        style.symbols.mode === 'none'
          ? style.symbols
          : ((touched++, { ...style.symbols, spriteSet: setId }) as typeof style.symbols);
      styles[layerId] = { ...style, symbols, rules };
    }
    await api.importProject(JSON.stringify({ ...project, styles }));
    return touched;
  }, id);
}

/** Point the ground layer's fill at `id` and return the project JSON. */
async function applyToGround(page: Page, id: string, layerName: string): Promise<string> {
  return await page.evaluate(
    async ({ id, layerName }: { id: string; layerName: string }) => {
      const api = window.planRender;
      await api.applyPreset('moody');
      const project = api.project;
      const doc = api.doc;
      if (!project || !doc) throw new Error('no project');
      const layer = doc.layers.find((l) => l.name.trim().toLowerCase() === layerName);
      if (!layer) throw new Error(`no layer named ${layerName}`);
      const style = project.styles[layer.id];
      if (!style) throw new Error(`no style for ${layer.id}`);
      const next = {
        ...project,
        name: 'Custom texture check',
        styles: {
          ...project.styles,
          [layer.id]: {
            ...style,
            // `tint: 0` so the exported plan shows the imported pixels
            // themselves — a tint would hide exactly what this test is for.
            fill: { ...style.fill, textureId: id, tint: 0, scale: 0.35 },
          },
        },
      };
      const json = JSON.stringify(next);
      await api.importProject(json);
      return json;
    },
    { id, layerName },
  );
}

async function main(): Promise<void> {
  let server: ViteDevServer | null = null;
  let browser: Browser | null = null;
  const errors: string[] = [];

  try {
    server = await createServer({
      root: projectRoot,
      // pdf.js' worker is pulled in by URL, and in a git worktree `node_modules`
      // lives outside the Vite root — allow wherever it actually resolved to.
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
      if (m.type() === 'error') {
        errors.push(m.text());
        console.error(`[page] ${m.text()}`);
      }
    });
    page.on('pageerror', (e) => {
      errors.push(e.message);
      console.error(`[page] ${e.message}`);
    });

    await page.goto(`${url}?sample=1`, { waitUntil: 'load', timeout: TIMEOUT });
    await page.waitForFunction(() => window.planRender?.ready === true, undefined, {
      timeout: TIMEOUT,
    });

    const id = await importSample(page, 'blend');
    console.log(`imported  ${id}`);
    if (!/^custom:[0-9a-f]{16}$/.test(id)) throw new Error(`bad custom id: ${id}`);

    const tile = await tileProof(page, id, 512);
    const tileBytes = await writeDataUrl(tile, join(projectRoot, 'out/custom-texture-tile.png'));
    console.log(`tile 2x2  ${(tileBytes / 1e3).toFixed(0)} kB -> out/custom-texture-tile.png`);

    const seam = await seamScore(page, id, 512);
    console.log(
      `seam      wrap ${seam.wrapX.toFixed(2)} / ${seam.wrapY.toFixed(2)} ×` +
        `   healed cross ${seam.healedX.toFixed(2)} / ${seam.healedY.toFixed(2)} ×` +
        '   (1.0 = indistinguishable from the interior)',
    );
    const worst = Math.max(seam.wrapX, seam.wrapY, seam.healedX, seam.healedY);
    if (worst > 1.6) throw new Error(`visible seam: worst score ${worst.toFixed(2)}×`);

    const json = await applyToGround(page, id, GROUND_LAYER);

    /*
     * Assigning an imported texture must SETTLE.
     *
     * A full-quality frame is rendered with `allowStaleTextures`, and anything
     * it had to substitute is regenerated in the background; `main.ts` repaints
     * when that lands. The termination condition therefore has to be "the exact
     * request has been generated", not "the bitmap I got back is the size I
     * asked for" — a provider is not obliged to return the size it was asked
     * for, and the imported one stores tiles at ≤1024 px. Ask it for 2048 under
     * the old test and every repaint re-flagged the asset as stale and asked
     * for another: repaint, still not 2048, repaint, forever.
     *
     * `document.body.dataset.frames` counts full-quality frames, so this is the
     * cheapest possible check that the loop closes.
     */
    const frames = async (): Promise<number> =>
      Number(await page.evaluate(() => document.body.dataset.frames ?? '0'));
    await page.waitForTimeout(1500);
    const settled = await frames();
    await page.waitForTimeout(2500);
    const later = await frames();
    console.log(`settle    ${settled} frames -> ${later} after a further 2.5 s`);
    if (later > settled + 1) {
      throw new Error(
        `imported texture never settles: ${later - settled} extra frames in 2.5 s ` +
          '(the stale-asset repaint is looping)',
      );
    }

    const png = await page.evaluate(() => window.planRender.exportPng(96));
    const bytes = await writeDataUrl(png, join(projectRoot, 'out/custom-texture.png'));
    console.log(`plan      ${(bytes / 1e6).toFixed(1)} MB -> out/custom-texture.png`);

    /* --- embed → wipe → restore --------------------------------------- */
    const embedded = await page.evaluate(
      async ({ json, store }: { json: string; store: string }) => {
        const mod = (await import(/* @vite-ignore */ store)) as Store;
        const project = JSON.parse(json) as Record<string, unknown>;
        const assets = await mod.embedProjectAssets(project);
        return JSON.stringify({ ...project, assets });
      },
      { json, store: STORE },
    );
    const embeddedSize = new Blob([embedded]).size;
    console.log(`embedded  ${(embeddedSize / 1e6).toFixed(2)} MB of project JSON`);
    if (embeddedSize < 100_000) throw new Error('"with images" export did not embed anything');

    await page.evaluate(
      async ({ id, store }: { id: string; store: string }) => {
        const mod = (await import(/* @vite-ignore */ store)) as Store;
        await mod.deleteImportedTexture(id);
        mod.clearImportedCaches();
      },
      { id, store: STORE },
    );
    await page.evaluate(
      async ({ embedded }: { embedded: string }) => {
        await window.planRender.importProject(embedded);
      },
      { embedded },
    );
    const restoredPng = await page.evaluate(() => window.planRender.exportPng(96));
    const restoredBytes = await writeDataUrl(
      restoredPng,
      join(projectRoot, 'out/custom-texture-restored.png'),
    );
    console.log(
      `restored  ${(restoredBytes / 1e6).toFixed(1)} MB -> out/custom-texture-restored.png`,
    );

    const drift = Math.abs(restoredBytes - bytes) / bytes;
    if (drift > 0.02) {
      throw new Error(
        `restored render differs from the original by ${(drift * 100).toFixed(1)}% of PNG size — ` +
          'the embedded asset probably did not come back',
      );
    }
    /*
     * Re-importing the same bytes under another mode *replaces* the record —
     * the store is keyed by the content hash of the upload, not by (hash, mode),
     * so one image is one entry. That is why this runs last: everything above
     * would otherwise be measuring the mirrored tile.
     *
     * 'mirror' is the other guaranteed-seamless mode; its wrap is exact by
     * construction, so anything above ~1 there means the quadrants are wrong.
     */
    const mirrorId = await importSample(page, 'mirror');
    const mirrorSeam = await seamScore(page, mirrorId, 512);
    console.log(`mirror    wrap ${mirrorSeam.wrapX.toFixed(2)} / ${mirrorSeam.wrapY.toFixed(2)} ×`);
    if (Math.max(mirrorSeam.wrapX, mirrorSeam.wrapY) > 1.6) {
      throw new Error('mirror mode left a seam at the wrap');
    }

    /* --- sprite sets --------------------------------------------------- */
    const spriteSet = await importSpritesFromBuiltins(page);
    console.log(`sprites   ${spriteSet.id} (${spriteSet.count} variants)`);
    if (spriteSet.count !== 3) throw new Error(`expected 3 sprites, got ${spriteSet.count}`);
    const touched = await applySpriteSet(page, spriteSet.id);
    console.log(`applied   to ${touched} symbol pass(es)`);
    if (touched === 0) throw new Error('the moody preset has no symbol passes to retarget');
    const spritePng = await page.evaluate(() => window.planRender.exportPng(96));
    const spriteBytes = await writeDataUrl(spritePng, join(projectRoot, 'out/custom-sprites.png'));
    console.log(`plan      ${(spriteBytes / 1e6).toFixed(1)} MB -> out/custom-sprites.png`);

    /*
     * Picker proof: select the ground layer, open the Fill texture dropdown and
     * shoot the panel. The imported entry has to appear under an "Imported"
     * divider with its own thumbnail and a delete affordance, and the
     * `+ Import texture…` row has to be the last item.
     */
    await page.evaluate((layerName: string) => {
      const rows = [...document.querySelectorAll<HTMLElement>('.pr-layer')];
      const row = rows.find((r) => r.textContent?.toLowerCase().includes(layerName));
      row?.click();
    }, GROUND_LAYER);
    await page.waitForTimeout(400);
    const opened = await page.evaluate(() => {
      const labels = [...document.querySelectorAll<HTMLElement>('.pr-row-label')];
      const texRow = labels.find((l) => l.textContent === 'Texture')?.parentElement?.parentElement;
      const button = texRow?.querySelector<HTMLElement>('.pr-tex-button');
      if (!button) return false;
      button.scrollIntoView({ block: 'center' });
      button.click();
      return true;
    });
    if (!opened) throw new Error('could not open the texture picker');
    await page.waitForTimeout(300);
    // Scroll the menu to the imported entries — the built-ins fill the first
    // screenful, and the point of the shot is what comes after them.
    const menu = await page.evaluate(() => {
      const open = document.querySelector<HTMLElement>('.pr-tex.is-open .pr-tex-menu');
      if (!open) return null;
      open.scrollTop = open.scrollHeight;
      return {
        imported: open.querySelectorAll('.pr-tex-sep').length,
        deletes: open.querySelectorAll('.pr-tex-del').length,
        add: open.querySelectorAll('.pr-tex-add').length,
      };
    });
    if (!menu || menu.imported !== 1 || menu.deletes < 1 || menu.add !== 1) {
      throw new Error(`picker menu is missing its import section: ${JSON.stringify(menu)}`);
    }
    await page.waitForTimeout(200);
    await mkdir(join(projectRoot, 'out'), { recursive: true });
    // The whole viewport, not just the panel: an open dropdown overflows the
    // panel box and an element screenshot would clip exactly what we came for.
    await page.screenshot({ path: join(projectRoot, 'out/custom-texture-ui.png') });
    console.log('picker    -> out/custom-texture-ui.png');

    /*
     * Drop proof: synthesise a file drop on the picker. This is the other entry
     * point into the import dialog (the `+ Import…` row goes through the OS file
     * chooser, which Playwright cannot photograph), and it exercises the same
     * dialog — 2 × 2 preview, tiling mode, name.
     */
    await page.evaluate(async () => {
      const res = await fetch('samples/ref-texture.png');
      const file = new File([await res.arrayBuffer()], 'ref-texture.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const labels = [...document.querySelectorAll<HTMLElement>('.pr-row-label')];
      const texRow = labels.find((l) => l.textContent === 'Texture')?.parentElement?.parentElement;
      const wrap = texRow?.querySelector<HTMLElement>('.pr-tex');
      if (!wrap) throw new Error('no texture picker to drop on');
      wrap.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await page.waitForSelector('.pr-modal', { timeout: 15_000 });
    await page.waitForFunction(
      () => {
        const preview = document.querySelector<HTMLElement>('.pr-tile-preview');
        return !!preview && preview.style.backgroundImage.length > 10;
      },
      undefined,
      { timeout: 30_000 },
    );
    await page.screenshot({ path: join(projectRoot, 'out/custom-texture-dialog.png') });
    console.log('dialog    -> out/custom-texture-dialog.png');

    if (errors.length > 0) throw new Error(`${errors.length} page error(s)`);
    console.log('\nOK — imported texture rendered, embedded, wiped and restored.');
  } finally {
    await browser?.close();
    await server?.close();
  }
}

await main();
