/**
 * Does adding a colour sub-rule move pixels the rule has nothing to say about?
 *
 *   npx tsx scripts/rule-order-check.ts
 *
 * `LayerStyle.rules` splits a layer's items into passes. Expanded the obvious
 * way — base pass, then one pass per rule — that split *reorders the drawing*:
 * the claimed items stop painting where they did in the content stream and
 * start painting after everything no rule claimed. The inspector's colour
 * census invites the problem directly (click a swatch, get a rule), so the
 * renderer puts unbuffered rule passes back into source order and merges
 * adjacent runs that paint identically. See `passesFor` in
 * `src/engine/renderer.ts` and CONTRACTS §4.
 *
 * This checks the property that follows: **a rule that does not change how its
 * items paint does not change a pixel.**
 *
 * The probe goes on `plastnice1m` — 312 contour polylines, one material, no
 * rules of its own, painted as 50%-alpha strokes that cross each other, so a
 * reordering shows up in the pixels. Its `match` is a size window at the
 * layer's median radius, which claims about half of them and leaves the rest
 * to the base pass; a rule claiming everything, or nothing, would prove
 * nothing about ordering.
 *
 * Three inert rules are tried, and they exercise different machinery:
 *
 *   1. an empty style patch                   — dropped by `activeRules`
 *   2. a patch that resolves back to the base — dropped by `activeRules`
 *   3. a patch differing only in fields no paint reads (`symbols.seed` on a
 *      layer with `symbols.mode: 'none'`, `effects.grainScale` at grain 0) —
 *      **kept** as a rule, and identical only because its pass is interleaved
 *      back into source order and merged with the base pass.
 *
 * Case 3 is the regression: before the interleave it produced a different
 * image. Two controls guard the check itself — a rule that really recolours
 * must differ, and re-exporting the base project must not.
 *
 * Exit code 0 only when every check passes.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

const server = await createServer({ root: projectRoot, server: { port: 0 }, logLevel: 'warn' });
await server.listen();
const url = server.resolvedUrls?.local[0];
if (!url) throw new Error('rule-order-check: vite gave no local url');

const browser = await chromium.launch({
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.on('pageerror', (e) => console.error(`[page] ${e.message}`));
await page.goto(`${url}?sample=1`, { waitUntil: 'load' });
await page.waitForFunction(() => window.planRender?.ready === true, undefined, { timeout: 300_000 });

/** Low enough that ten exports of the sample finish in a couple of minutes. */
const DPI = 40;

interface Report extends Record<string, string> {
  split: string;
  reference: string;
  passesBase: string;
  passesProbe: string;
  empty: string;
  redundant: string;
  inertFields: string;
  recolour: string;
  referenceAgain: string;
}

// A string, not a closure: esbuild's `keepNames` rewrites named functions —
// `const f = () => {}` included — into `__name(f, "f")`, and `__name` does not
// exist in the page. `scripts/perf.ts` does the same thing for the same reason.
const results = (await page.evaluate(`(async () => {
  const api = window.planRender;
  await api.applyPreset('moody');
  const base = JSON.parse(JSON.stringify(api.project));
  const layer = api.doc.layers.filter(l => l.name === 'plastnice1m')[0];
  const radii = api.doc.items
    .filter(i => i.layerId === layer.id)
    .map(i => (i.circle ? i.circle.r : Math.max(i.bbox.w, i.bbox.h) / 2))
    .sort((a, b) => a - b);
  const cut = radii[Math.floor(radii.length / 2)];
  const claimed = radii.filter(r => r >= cut).length;
  const hash = s => {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
    return h.toString(16);
  };
  const withRule = style => {
    const next = JSON.parse(JSON.stringify(base));
    const s = next.styles[layer.id];
    s.rules = [{ id: 'probe', name: 'probe', match: { minRadius: cut }, style }].concat(s.rules || []);
    return next;
  };
  const shoot = async project => {
    await api.importProject(JSON.stringify(project));
    await api.render();
    return hash(await api.exportPng(${DPI}));
  };
  const passes = async project => {
    await api.importProject(JSON.stringify(project));
    await api.render();
    return api.profile.layers.map(l => l.layerId + (l.buffered ? '*' : '')).join(' ');
  };
  // The first export of a session differs from every later one — some asset or
  // font is still settling — so the reference is the *second* shot of the base
  // project. The 'base project again' control at the end is what proves the
  // steady state really is steady.
  await shoot(base);
  const reference = await shoot(base);
  const redundantStyle = { stroke: { enabled: true, color: '#f6f2e6', width: 0.55, opacity: 0.5, useSourceWidth: false } };
  return {
    split: claimed + '/' + radii.length + ' claimed at r>=' + cut.toFixed(1),
    reference,
    passesBase: await passes(base),
    passesProbe: await passes(withRule({ symbols: { seed: 4242 }, effects: { grainScale: 9 } })),
    empty: await shoot(withRule({})),
    redundant: await shoot(withRule(redundantStyle)),
    inertFields: await shoot(withRule({ symbols: { seed: 4242 }, effects: { grainScale: 9 } })),
    recolour: await shoot(withRule({ stroke: { enabled: true, mode: 'color', color: '#ff0000', opacity: 1 } })),
    referenceAgain: await shoot(base),
  };
})()`)) as Report;

console.log(`\nprobe split:   ${results.split}`);
console.log(`passes, base:  ${results.passesBase}`);
console.log(`passes, probe: ${results.passesProbe}`);
console.log('  (* = buffered; the probe must not add a pass)\n');

let bad = 0;
const check = (name: string, wantIdentical: boolean, got: string): void => {
  const identical = got === results.reference;
  const ok = identical === wantIdentical;
  if (!ok) bad++;
  console.log(
    `${ok ? '  ok  ' : ' FAIL '} ${name.padEnd(36)} ${identical ? 'identical' : 'differs'} ` +
      `(${got} vs ${results.reference})`,
  );
};
check('empty rule style', true, results.empty);
check('rule that resolves to the base', true, results.redundant);
check('rule differing only in inert fields', true, results.inertFields);
check('control: a rule that recolours', false, results.recolour);
check('control: the base project again', true, results.referenceAgain);

await browser.close();
await server.close();
console.log(`\nrule ordering: ${bad === 0 ? 'all checks passed' : `${bad} FAILURE(S)`}`);
process.exit(bad === 0 ? 0 : 1);
