/**
 * Engine test harness.
 *
 *   npm run test:engine
 *   npm run test:engine -- --headed --out out/engine
 *
 * Boots the Vite dev server, opens `scripts/engine-page.html` in Chromium and
 * runs the assertions defined there against the real `samples/tloris.pdf`. The
 * engine needs a canvas, a WebGL2 context and `CompressionStream`, so there is
 * no useful Node-only unit surface — this *is* the test.
 *
 * Exit code is 0 only when every check passes. Renders are written to `out/`
 * so a failure can be eyeballed.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  ms?: number;
}

interface EngineReport {
  ok: boolean;
  blurBackend: string;
  streamingPng: boolean;
  layers: { name: string; id: string; items: number; closed: number; circles: number }[];
  checks: Check[];
  images: Record<string, string>;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function option(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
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

async function main(): Promise<void> {
  const outDir = resolve(projectRoot, option('out', 'out/engine'));
  await mkdir(outDir, { recursive: true });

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
    const base = server.resolvedUrls?.local[0];
    if (!base) throw new Error('vite did not report a local URL');

    browser = await chromium.launch({
      headless: !flag('headed'),
      args: ['--enable-unsafe-swiftshader'],
    });
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.on('console', (m) => {
      const text = m.text();
      if (m.type() === 'error') console.error(`[page] ${text}`);
      else if (text.trim()) console.log(`[page] ${text}`);
    });
    page.on('pageerror', (e) => console.error(`[page] ${e.message}\n${e.stack ?? ''}`));

    const url = new URL('scripts/engine-page.html', base).href;
    console.log(`opening ${url}`);
    await page.goto(url, { waitUntil: 'load', timeout: 120_000 });
    await page.waitForFunction(() => typeof window.engineTest?.run === 'function', undefined, {
      timeout: 120_000,
    });

    const report = (await page.evaluate(() => window.engineTest.run())) as EngineReport;

    for (const [name, dataUrl] of Object.entries(report.images)) {
      const file = join(outDir, `${name}.png`);
      await writeFile(file, Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'));
      console.log(`wrote ${file}`);
    }

    console.log('');
    console.log(`blur backend      ${report.blurBackend}`);
    console.log(`streaming PNG     ${report.streamingPng}`);
    console.log('');
    console.log('layer                              items   closed  circles');
    for (const layer of report.layers) {
      console.log(
        `  ${layer.name.padEnd(32)}${String(layer.items).padStart(6)}` +
          `${String(layer.closed).padStart(9)}${String(layer.circles).padStart(9)}`,
      );
    }
    console.log('');
    for (const check of report.checks) {
      const ms = check.ms !== undefined ? ` ${check.ms.toFixed(0)}ms` : '';
      console.log(`${check.ok ? '  ok  ' : ' FAIL '} ${check.name} — ${check.detail}${ms}`);
    }
    console.log('');
    console.log(report.ok ? 'engine: all checks passed' : 'engine: FAILURES');
    if (!report.ok) process.exitCode = 1;
  } finally {
    await browser?.close();
    await server?.close();
  }
}

// `window.engineTest` is declared by `scripts/engine-page.ts`, which is in the
// same program — a second declaration here would only have to be kept in step
// with it, and TypeScript rejects the two if they ever drift.

await main();
