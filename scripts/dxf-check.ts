/**
 * Visual DXF check — render the exported file with a *third-party* renderer.
 *
 *   npm run dxf-check                       # samples/tloris.dxf -> out/dxf-check.svg + .png
 *   npm run dxf-check -- --in other.dxf
 *
 * The round-trip assertions in `scripts/dxf-export.ts` prove the numbers came
 * back; this proves the drawing *looks* like the plan. It hands the file to the
 * `dxf` package's `toSVG` — an implementation that shares no code with ours —
 * and screenshots the result in Chromium, so a wrong y-flip, a bad unit scale
 * or a mangled polyline is visible at a glance.
 *
 * `toSVG` draws linework only: `HATCH` fills and `IMAGE` rasters are not part of
 * its output, so the picture is the vector skeleton, not the styled render.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function option(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main(): Promise<void> {
  const inPath = resolve(projectRoot, option('in', 'samples/tloris.dxf'));
  const svgPath = resolve(projectRoot, option('out', 'out/dxf-check.svg'));
  const pngPath = svgPath.replace(/\.svg$/, '.png');
  const width = Number(option('width', '1600'));

  const text = await readFile(inPath, 'utf8');
  const dxfModule = 'dxf';
  const dxfPkg = (await import(dxfModule)) as unknown as {
    Helper: new (text: string) => { toSVG: () => string };
  };

  const t0 = Date.now();
  const svg = new dxfPkg.Helper(text).toSVG();
  process.stdout.write(
    `Rendered ${inPath} -> SVG (${(svg.length / 1e6).toFixed(1)} MB, ${Date.now() - t0} ms)\n`,
  );

  await mkdir(dirname(svgPath), { recursive: true });
  await writeFile(svgPath, svg, 'utf8');

  // A white card behind the SVG: `toSVG` emits black strokes with no background,
  // which on a transparent screenshot reads as an empty image.
  const html = `<!doctype html><meta charset="utf-8"><style>
    html,body{margin:0;background:#fff}
    svg{width:${width}px;height:auto;display:block}
  </style>${svg}`;
  const htmlPath = `${svgPath}.html`;
  await writeFile(htmlPath, html, 'utf8');

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.goto(`file://${htmlPath}`);
    await page.waitForTimeout(500);
    const element = (await page.$('svg')) ?? page.locator('body');
    await element.screenshot({ path: pngPath });
  } finally {
    await browser.close();
  }
  process.stdout.write(`Wrote ${svgPath}\nWrote ${pngPath}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${String(err)}\n`);
  process.exitCode = 1;
});
