/**
 * Text-label test harness.
 *
 *   npm run test:text
 *   npm run test:text -- --headed --out out
 *
 * Boots the Vite dev server, opens `scripts/text-page.html` in Chromium and runs
 * the assertions defined there against the real `samples/tloris.pdf`: every text
 * run's transform is checked against pdf.js' own ground truth, and a crop around
 * the “center za obiskovalce” label is rendered by both pdf.js and our text pass
 * and cross-correlated.
 *
 * Exit code is 0 only when every check passes. The crops are written to `out/`
 * (`crop-text.png` is the Moody render of the label) so a failure can be read.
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
}

interface TextReport {
  ok: boolean;
  runs: number;
  checks: Check[];
  worst: { str: string; dx: number; dy: number; dAngleDeg: number }[];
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
  const outDir = resolve(projectRoot, option('out', 'out'));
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
      args: ['--enable-unsafe-swiftshader'],
    });
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    page.on('console', (m) => {
      const text = m.text();
      if (m.type() === 'error') console.error(`[page] ${text}`);
      else if (text.trim()) console.log(`[page] ${text}`);
    });
    page.on('pageerror', (e) => console.error(`[page] ${e.message}\n${e.stack ?? ''}`));

    const url = new URL('scripts/text-page.html', base).href;
    console.log(`opening ${url}`);
    await page.goto(url, { waitUntil: 'load', timeout: 120_000 });
    await page.waitForFunction(() => typeof window.textTest?.run === 'function', undefined, {
      timeout: 120_000,
    });

    const report = (await page.evaluate(() => window.textTest.run())) as TextReport;

    for (const [name, dataUrl] of Object.entries(report.images)) {
      const file = join(outDir, `${name}.png`);
      await writeFile(file, Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'));
      console.log(`wrote ${file}`);
    }

    console.log('');
    console.log(`text runs         ${report.runs}`);
    console.log('');
    console.log('largest baseline deltas vs pdf.js');
    for (const w of report.worst) {
      console.log(
        `  ${w.str.padEnd(20)} dx ${w.dx.toFixed(4)}  dy ${w.dy.toFixed(4)}  dθ ${w.dAngleDeg.toFixed(4)}°`,
      );
    }
    console.log('');
    for (const c of report.checks) {
      console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name.padEnd(52)} ${c.detail}`);
    }
    console.log('');
    console.log(report.ok ? 'all checks passed' : 'FAILURES');
    if (!report.ok) process.exitCode = 1;
  } finally {
    await browser?.close();
    await server?.close();
  }
}

declare global {
  interface Window {
    textTest: { run: () => Promise<TextReport> };
  }
}

await main();
