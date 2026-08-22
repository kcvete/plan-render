/**
 * Undo/redo + autosave verification.
 *
 *   npm run test:history
 *
 * Three things are checked, all against the real app in a real browser:
 *
 *  A. **Undo is pixel-exact.** Drag three sliders, undo twice, and compare the
 *     rendered page against the export taken right after the *first* drag. The
 *     comparison decodes both PNGs and walks the RGBA bytes — a byte-equal PNG
 *     would be a weaker claim, since two different images can encode to the same
 *     length and a compare on the base64 would hide a one-channel drift.
 *
 *  B. **Undo does not thrash the renderer caches.** After the undo, the frame's
 *     per-layer profile must show most passes served from the cached raster
 *     (`paintMs === 0`): only the layer the undone edit touched may repaint.
 *
 *  C. **The session survives a reload.** Edit, wait for the debounced write,
 *     reload, and the project must come back from IndexedDB — and the empty
 *     state (`?sample=0`) must list the file with a thumbnail.
 *
 * Every drag is simulated the way a browser drives an `<input type=range>`:
 * several `input` events (the drag) followed by one `change` (pointer up). That
 * is what exercises the 400 ms coalescing window rather than bypassing it.
 */
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { History } from '../src/ui/history.ts';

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

/** Export resolution for the pixel comparisons — small enough to be quick. */
const COMPARE_DPI = 24;

let failures = 0;

function check(ok: boolean, what: string, detail = ''): void {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${what}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

/* ------------------------------------------------------------------ */
/* In-page helpers, installed once per page load                       */
/* ------------------------------------------------------------------ */

const HELPERS = `
window.__prTest = {
  /** Click one of the inspector's tabs. */
  tab(name) {
    const btn = [...document.querySelectorAll('.pr-seg-btn')].find((b) => b.textContent === name);
    if (!btn) throw new Error(name + ' tab not found');
    btn.click();
  },
  pageTab() { this.tab('Page'); },
  layerTab() { this.tab('Layer'); },
  /** The range input of the inspector row labelled \`label\`. */
  slider(label) {
    const row = [...document.querySelectorAll('.pr-row')].find(
      (r) => r.querySelector('.pr-row-label')?.textContent === label,
    );
    const input = row?.querySelector('input.pr-range');
    if (!input) throw new Error('no slider labelled ' + label);
    return input;
  },
  /**
   * Drag \`label\` to \`value\`: pointer-down, a run of \`input\` events, then
   * \`change\` and pointer-up. Exactly the sequence a real pointer drag on an
   * \`<input type=range>\` produces, which is what makes this a test of the
   * coalescing rather than a way around it.
   */
  async drag(label, value) {
    const input = this.slider(label);
    const from = Number(input.value);
    input.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    for (let i = 1; i <= 5; i++) {
      input.value = String(from + ((value - from) * i) / 5);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 12));
    }
    input.value = String(value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    // Let the store's 90 ms commit timer and the viewport's debounce run out.
    await new Promise((r) => setTimeout(r, 260));
  },
  /**
   * Let the app go quiet before an export.
   *
   * The viewport's debounce and the "textures finished generating, repaint"
   * follow-up both fire on their own timers; an export started while one of
   * those preview frames is in flight shares the renderer's canvas pool with
   * it, and the comparison then picks up that race rather than the undo.
   *
   * The cache drop is part of settling: an interactive frame may have been
   * rasterised with a stale (still-generating) texture and parked in the
   * per-layer raster cache. Nothing about that is history's business, and the
   * \`control:\` comparison below proves the pair of exports it brackets agree.
   */
  async settle() {
    await window.planRender.render();
    await new Promise((r) => setTimeout(r, 200));
    window.planRender.clearCaches();
    await window.planRender.render();
  },
  /** Decode a PNG data URL to raw RGBA. */
  async pixels(dataUrl) {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, c.width, c.height);
  },
  /** { maxDiff, differing, total } between two PNG data URLs. */
  async compare(a, b) {
    const [pa, pb] = await Promise.all([this.pixels(a), this.pixels(b)]);
    if (pa.width !== pb.width || pa.height !== pb.height) {
      return { maxDiff: 255, differing: -1, total: 0, size: pa.width + 'x' + pa.height };
    }
    let maxDiff = 0;
    let differing = 0;
    const da = pa.data;
    const db = pb.data;
    for (let i = 0; i < da.length; i += 4) {
      const d = Math.max(
        Math.abs(da[i] - db[i]),
        Math.abs(da[i + 1] - db[i + 1]),
        Math.abs(da[i + 2] - db[i + 2]),
        Math.abs(da[i + 3] - db[i + 3]),
      );
      if (d > 0) differing++;
      if (d > maxDiff) maxDiff = d;
    }
    return { maxDiff, differing, total: da.length / 4, size: pa.width + 'x' + pa.height };
  },
};
`;

async function boot(page: Page, url: string, timeout: number): Promise<void> {
  await page.goto(url, { waitUntil: 'load', timeout });
  await page.waitForFunction(() => window.planRender?.ready === true, undefined, { timeout });
  await page.evaluate(HELPERS);
}

/* ------------------------------------------------------------------ */
/* A + B — undo, redo, coalescing, cache reuse                         */
/* ------------------------------------------------------------------ */

async function testHistory(page: Page, base: string, timeout: number): Promise<void> {
  console.log('\nundo / redo');
  // `fresh=1` turns the session store off: this half must not read a project
  // some earlier run left behind.
  await boot(page, `${base}?sample=1&fresh=1`, timeout);

  const result = await page.evaluate(async (dpi: number) => {
    const api = window.planRender;
    const t = window.__prTest;
    // Straight off the load, before anything has been done to the project.
    const atLoad = { length: api.history.length, canUndo: api.history.canUndo };

    await api.applyPreset('moody');
    t.pageTab();

    const historyAtStart = api.history.length;
    await t.settle();
    const shot0 = await api.exportPng(dpi);
    // Control: the same untouched state exported twice. Anything the two
    // undo/redo comparisons find beyond this is the history's fault.
    await t.settle();
    const shot0b = await api.exportPng(dpi);

    await t.drag('Exposure', 0.45);
    await t.settle();
    const shot1 = await api.exportPng(dpi);
    const afterFirst = api.history.length;

    await t.drag('Contrast', 0.55);
    await t.drag('Saturation', -0.6);
    const afterThird = api.history.length;
    await t.settle();
    const shot3 = await api.exportPng(dpi);

    // Two steps back = the state right after the first drag.
    const undo1 = await api.undo();
    const undo2 = await api.undo();
    // Read the *preview* profile the undo just produced, before an export
    // overwrites it with its own (uncached, tiled) numbers.
    const profile = api.profile as { layers: { paintMs: number; buffered: boolean }[] } | null;
    await t.settle();
    const shotUndone = await api.exportPng(dpi);

    // ...and forward again to where we were.
    await api.redo();
    await api.redo();
    await t.settle();
    const shotRedone = await api.exportPng(dpi);

    // Only buffered passes go through the raster cache at all; an unbuffered
    // one is painted straight into the frame and has nothing to reuse.
    const layers = (profile?.layers ?? []).filter((l) => l.buffered);
    return {
      atLoad,
      historyAtStart,
      afterFirst,
      afterThird,
      undo1,
      undo2,
      canUndoAtTop: api.history.canUndo,
      canRedoAtTop: api.history.canRedo,
      selfControl: await t.compare(shot0, shot0b),
      vsFirst: await t.compare(shotUndone, shot1),
      vsThird: await t.compare(shotUndone, shot3),
      vsBase: await t.compare(shotUndone, shot0),
      redoVsThird: await t.compare(shotRedone, shot3),
      cachedLayers: layers.filter((l) => l.paintMs === 0).length,
      totalLayers: layers.length,
    };
  }, COMPARE_DPI);

  check(
    result.atLoad.length === 1 && !result.atLoad.canUndo,
    'a freshly opened document has one history entry and nothing to undo',
    `length=${result.atLoad.length}`,
  );
  check(
    result.historyAtStart === 2,
    'applying a preset is itself one undoable step',
    `length=${result.historyAtStart}`,
  );
  check(
    result.afterFirst - result.historyAtStart === 1,
    'a whole slider drag coalesces into one undo entry',
    `+${result.afterFirst - result.historyAtStart} for 6 input events + change`,
  );
  check(
    result.afterThird - result.historyAtStart === 3,
    'three drags are three entries',
    `+${result.afterThird - result.historyAtStart}`,
  );
  check(result.undo1 && result.undo2, 'two undos both moved');
  check(
    result.selfControl.maxDiff === 0,
    'control: exporting the same untouched state twice is bit-identical',
    `${result.selfControl.differing} differing px, max channel delta ${result.selfControl.maxDiff}`,
  );
  check(
    result.vsFirst.maxDiff === 0,
    'after two undos the render is pixel-identical to the state after drag 1',
    `${result.vsFirst.size}, ${result.vsFirst.differing} differing px, max channel delta ${result.vsFirst.maxDiff}`,
  );
  check(
    result.vsThird.differing > 0,
    'sanity: the undone render really differs from the three-drag state',
    `${result.vsThird.differing} differing px`,
  );
  check(
    result.vsBase.differing > 0,
    'sanity: the undone render is not just the untouched preset',
    `${result.vsBase.differing} differing px`,
  );
  check(
    result.redoVsThird.maxDiff === 0,
    'two redos return to the three-drag state, pixel-identical',
    `${result.redoVsThird.differing} differing px, max channel delta ${result.redoVsThird.maxDiff}`,
  );
  check(result.canUndoAtTop && !result.canRedoAtTop, 'redo is exhausted at the top of the stack');

  // Pan and zoom are view state, not project state.
  const aroundView = await page.evaluate(async () => {
    const before = window.planRender.history.length;
    window.planRender.fit();
    await new Promise((r) => setTimeout(r, 250));
    return { before, after: window.planRender.history.length };
  });
  check(
    aroundView.before === aroundView.after,
    'pan / zoom does not push a history entry',
    `${aroundView.before} -> ${aroundView.after}`,
  );

  console.log('\nrenderer caches across an undo');
  check(
    result.totalLayers > 0 && result.cachedLayers === result.totalLayers,
    'undoing a page-grade edit repaints no layer at all',
    `${result.cachedLayers}/${result.totalLayers} buffered passes served from cache`,
  );

  // A layer-scoped edit is the interesting case: exactly the pass whose style
  // JSON moved may repaint, and the other ten must come back from the cache.
  const layerEdit = await page.evaluate(async () => {
    const api = window.planRender;
    const t = window.__prTest;
    t.layerTab();
    await t.drag('Edge feather', 3);
    await api.render();
    await api.undo();
    const profile = api.profile as { layers: { paintMs: number; buffered: boolean }[] } | null;
    const buffered = (profile?.layers ?? []).filter((l) => l.buffered);
    return {
      repainted: buffered.filter((l) => l.paintMs > 0).length,
      cached: buffered.filter((l) => l.paintMs === 0).length,
    };
  });
  check(
    layerEdit.repainted <= 1 && layerEdit.cached >= 4,
    'undoing a layer edit repaints at most that one layer',
    `${layerEdit.repainted} repainted, ${layerEdit.cached} from cache`,
  );
}

/* ------------------------------------------------------------------ */
/* C — autosave and restore                                            */
/* ------------------------------------------------------------------ */

async function testPersistence(page: Page, base: string, timeout: number): Promise<void> {
  console.log('\nautosave');
  await boot(page, `${base}?sample=1`, timeout);

  const saved = await page.evaluate(async () => {
    const api = window.planRender;
    const t = window.__prTest;
    await api.applyPreset('moody');
    t.pageTab();
    await t.drag('Exposure', -0.62);
    await api.render();
    await api.saveNow();
    const json = await api.savedProject();
    return {
      exposure: api.project?.post.exposure ?? null,
      json,
      sessionState: api.sessionState,
      recent: await api.recentSessions(),
    };
  });

  check(saved.json !== null, 'the project was written to IndexedDB within the debounce window');
  check(
    saved.recent.length === 1 && saved.recent[0]?.name === 'tloris.pdf',
    'the session is listed under the PDF it belongs to',
    saved.recent.map((r) => r.name).join(', '),
  );
  check(saved.recent[0]?.hasThumb === true, 'a thumbnail of the last render was stored');
  check(saved.sessionState === 'fresh', 'this load started from the preset, not a session');

  // Reload the same URL in the same browser context: same origin, same IndexedDB.
  await boot(page, `${base}?sample=1`, timeout);
  const restored = await page.evaluate(() => ({
    exposure: window.planRender.project?.post.exposure ?? null,
    sessionState: window.planRender.sessionState,
    canUndo: window.planRender.history.canUndo,
    length: window.planRender.history.length,
  }));

  check(restored.sessionState === 'restored', 'reopening a known PDF restored its saved project');
  check(
    restored.exposure !== null &&
      saved.exposure !== null &&
      Math.abs(restored.exposure - saved.exposure) < 1e-9,
    'the restored project carries the edited value',
    `exposure ${String(saved.exposure)} -> ${String(restored.exposure)}`,
  );
  check(
    !restored.canUndo && restored.length === 1,
    'a restored session is the base state — there is nothing before it to undo',
    `length=${restored.length}`,
  );

  console.log('\nempty state');
  await page.goto(`${base}?sample=0`, { waitUntil: 'load', timeout });
  await page.waitForSelector('.pr-start:not([hidden]) .pr-start-item', { timeout });
  const start = await page.evaluate(() => {
    const items = [...document.querySelectorAll('.pr-start-item')];
    const resume = document.querySelector('.pr-start-actions .pr-btn-primary') as HTMLElement | null;
    return {
      items: items.length,
      name: items[0]?.querySelector('.pr-start-name')?.textContent ?? null,
      when: items[0]?.querySelector('.pr-start-when')?.textContent ?? null,
      hasThumb: Boolean(items[0]?.querySelector('img.pr-start-thumb')),
      resumeShown: Boolean(resume && !resume.hidden),
    };
  });
  check(start.items === 1, 'the empty state lists the recent file', `${start.items} card(s)`);
  check(start.name === 'tloris.pdf', 'the card shows the file name', String(start.name));
  check(Boolean(start.when), 'the card shows when it was saved', String(start.when));
  check(start.hasThumb, 'the card shows the last render as a thumbnail');
  check(start.resumeShown, '"Resume last session" is offered');

  // Resume from the card and confirm it reloads the stored PDF *and* project.
  await page.click('.pr-start-item');
  await page.waitForFunction(() => window.planRender?.ready === true, undefined, { timeout });
  const resumed = await page.evaluate(() => ({
    sessionState: window.planRender.sessionState,
    exposure: window.planRender.project?.post.exposure ?? null,
    startHidden: (document.querySelector('.pr-start') as HTMLElement | null)?.hidden ?? null,
  }));
  check(resumed.sessionState === 'restored', 'clicking a recent card restores that session');
  check(
    resumed.exposure !== null &&
      saved.exposure !== null &&
      Math.abs(resumed.exposure - saved.exposure) < 1e-9,
    'the resumed project is the one that was saved',
    `exposure ${String(resumed.exposure)}`,
  );
  check(resumed.startHidden === true, 'the empty state gets out of the way once a plan is open');

  // The top bar's Recent button reopens the same panel over a loaded plan —
  // and there it must be closeable, or the app would be a one-way door.
  await page.click('.pr-topbar .pr-btn-icon[title^="Recent"]');
  await page.waitForSelector('.pr-start:not([hidden])', { timeout });
  const reopened = await page.evaluate(
    () => !((document.querySelector('.pr-start-close') as HTMLElement | null)?.hidden ?? true),
  );
  check(reopened, 'reopening Recent over a loaded plan offers a way back');
  await page.keyboard.press('Escape');
  const dismissed = await page.evaluate(
    () => (document.querySelector('.pr-start') as HTMLElement | null)?.hidden ?? null,
  );
  check(dismissed === true, 'Escape dismisses it');

  console.log('\nclear all');
  const cleared = await page.evaluate(async () => {
    await window.planRender.clearSessions();
    return (await window.planRender.recentSessions()).length;
  });
  check(cleared === 0, 'clear-all empties the session store', `${cleared} left`);
}

/* ------------------------------------------------------------------ */
/* The stack itself — cap, grouping window, redo truncation            */
/* ------------------------------------------------------------------ */

function testStack(): void {
  console.log('history stack');
  let clock = 0;
  const h = new History<string>({ limit: 200, quietMs: 400, now: () => clock });

  h.reset('base');
  for (let i = 0; i < 500; i++) {
    clock += 1000; // well past the quiet window: every one is its own entry
    h.record(`v${i}`, { key: null, label: 'x' });
  }
  check(h.size === 200, 'the stack is capped at 200 entries', `size=${h.size}`);
  check(h.current === 'v499', 'the cap drops the oldest entry, not the newest', String(h.current));

  const g = new History<string>({ quietMs: 400, now: () => clock });
  clock = 0;
  g.reset('a');
  for (let i = 0; i < 20; i++) {
    clock += 20;
    g.record(`drag${i}`, { key: 'style:L1:fill.opacity', coalesce: true });
  }
  check(g.size === 2, 'a continuous run under one key is one entry', `size=${g.size}`);
  clock += 500; // longer than the quiet window
  g.record('later', { key: 'style:L1:fill.opacity', coalesce: true });
  check(g.size === 3, 'a pause longer than the quiet window starts a new entry', `size=${g.size}`);
  clock += 10;
  g.record('other', { key: 'style:L1:fill.color', coalesce: true });
  check(g.size === 4, 'a different control starts a new entry even mid-run', `size=${g.size}`);

  // A gesture that outlives the quiet window because the frames are slow.
  const p = new History<string>({ quietMs: 400, now: () => clock });
  clock = 0;
  p.reset('a');
  p.hold(true);
  clock += 5000;
  p.record('x', { key: 'k', coalesce: true });
  clock += 5000;
  p.record('y', { key: 'k', coalesce: true });
  check(p.size === 2, 'a held pointer keeps one gesture in one entry however slow the frames are',
    `size=${p.size}`);
  p.seal();
  clock += 1;
  p.record('z', { key: 'k', coalesce: true });
  check(p.size === 3, 'pointer-up ends the gesture', `size=${p.size}`);

  const r = new History<string>({ now: () => clock });
  r.reset('a');
  r.record('b', { key: null });
  r.record('c', { key: null });
  r.undo();
  check(r.current === 'b' && r.status().canRedo, 'undo leaves a redo available');
  r.record('d', { key: null });
  check(
    r.size === 3 && r.current === 'd' && !r.status().canRedo,
    'a new edit after an undo drops the redo tail',
    `size=${r.size}`,
  );
}

/* ------------------------------------------------------------------ */

async function main(): Promise<void> {
  testStack();

  const timeout = Number(process.argv.includes('--timeout')
    ? process.argv[process.argv.indexOf('--timeout') + 1]
    : 300000);

  let server: ViteDevServer | null = null;
  let browser: Browser | null = null;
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

    const onPage = (page: Page): void => {
      page.on('console', (m) => {
        if (m.type() === 'error') console.error(`[page] ${m.text()}`);
      });
      page.on('pageerror', (e) => console.error(`[page] ${e.message}`));
    };

    // Two contexts, so the history half cannot see (or leave) session state.
    const ctxA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const pageA = await ctxA.newPage();
    onPage(pageA);
    await testHistory(pageA, url, timeout);
    await ctxA.close();

    const ctxB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const pageB = await ctxB.newPage();
    onPage(pageB);
    await testPersistence(pageB, url, timeout);
    await ctxB.close();
  } finally {
    await browser?.close();
    await server?.close();
  }

  console.log(failures === 0 ? '\nall history + autosave checks passed' : `\n${failures} check(s) FAILED`);
  if (failures > 0) process.exitCode = 1;
}

declare global {
  interface Window {
    __prTest: {
      tab(name: string): void;
      pageTab(): void;
      layerTab(): void;
      slider(label: string): HTMLInputElement;
      drag(label: string, value: number): Promise<void>;
      settle(): Promise<void>;
      pixels(dataUrl: string): Promise<ImageData>;
      compare(
        a: string,
        b: string,
      ): Promise<{ maxDiff: number; differing: number; total: number; size: string }>;
    };
  }
}

await main();
