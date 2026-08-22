/**
 * DXF export harness + validator.
 *
 *   npm run dxf                          # samples/tloris.pdf -> samples/tloris.dxf
 *   npm run dxf -- --preset flat --scale 1 --units mm
 *   npm run dxf -- --no-check            # write only, skip validation
 *
 * Runs the vector half of `src/export/dxfExport.ts` under Node (no canvas),
 * writes the `.dxf`, then reads it back **three** ways and cross-checks:
 *
 *   1. a raw group-code tokenizer written here, which knows nothing about the
 *      exporter and counts `(layer, entity type)` straight out of the file;
 *   2. `dxf-parser` — layer table, entity geometry, coordinates;
 *   3. the `dxf` package — a second, independent implementation.
 *
 * Neither library covers every entity type (`dxf-parser` skips `HATCH` and
 * `IMAGE`, `dxf` skips `IMAGE`), so the per-layer comparisons are restricted to
 * what each one actually supports — that is what the raw tokenizer is for.
 *
 * Raster layers get a stub 8x8 PNG rather than a real engine render, which is
 * enough to exercise the `IMAGE` / `IMAGEDEF` / `OBJECTS` plumbing. The real
 * rasters come from the browser (`renderLayerImageWithEngine`).
 *
 * Exit code is 0 only when every check passes.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import DxfParser from 'dxf-parser';
import { NODE_PDFJS_ASSETS } from './pdfjs-node';
import { loadPlanDocument } from '../src/core/loadPdf';
import { applyPreset, createProject, styleFor } from '../src/core/project';
import { presetById } from '../src/ui/presets';
import {
  exportDxf,
  type DxfExportOptions,
  type DxfExportResult,
  type LayerImageRenderer,
} from '../src/export/dxfExport';
import type { PlanDocument, Project } from '../src/types';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/** An 8x8 RGBA PNG — a stand-in for the engine's per-layer raster. */
const STUB_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAEklEQVR4nGPIXWy3BR9mGBkKADjmgIE5I8fMAAAAAElFTkSuQmCC';

/** Entity types `dxf-parser` implements. Anything else it silently drops. */
const DXF_PARSER_TYPES = new Set([
  'LWPOLYLINE',
  'POLYLINE',
  'LINE',
  'CIRCLE',
  'ARC',
  'ELLIPSE',
  'POINT',
  'TEXT',
  'MTEXT',
  'SPLINE',
  'INSERT',
  'SOLID',
  'DIMENSION',
]);

function option(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

const stubRenderer: LayerImageRenderer = () =>
  Promise.resolve({
    blob: new Blob([Buffer.from(STUB_PNG, 'base64')], { type: 'image/png' }),
    width: 8,
    height: 8,
  });

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const checks: Check[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  checks.push({ name, ok, detail });
}

async function main(): Promise<void> {
  const pdfPath = resolve(projectRoot, option('pdf', 'samples/tloris.pdf'));
  const outPath = resolve(projectRoot, option('out', 'samples/tloris.dxf'));
  const presetId = option('preset', 'moody');
  const scaleDenominator = Number(option('scale', '500'));
  const units = option('units', 'm') === 'm' ? 'm' : 'mm';

  process.stdout.write(`Loading ${pdfPath}\n`);
  const bytes = new Uint8Array(await readFile(pdfPath));
  const { pdf, doc } = await loadPlanDocument(bytes, NODE_PDFJS_ASSETS);
  process.stdout.write(
    `  ${doc.layers.length} layers, ${doc.items.length.toLocaleString()} items, ` +
      `${doc.pageSize.width} x ${doc.pageSize.height} pt\n`,
  );

  const preset = presetById(presetId);
  const project = preset ? applyPreset(doc, preset) : createProject(doc, presetId);

  const common = {
    scaleDenominator,
    units,
    includeHiddenStrokes: flag('hidden'),
    renderLayerImage: stubRenderer,
  } as const;

  // The written sample stays vector-only: the stub rasters below are 8x8 test
  // pixels, and a DXF whose IMAGEDEFs point at those would open looking broken.
  // The IMAGE plumbing is checked on its own in-memory probe instead.
  const t0 = Date.now();
  const result = await exportDxf(doc, project, {
    ...common,
    images: flag('images'),
    baseName: 'tloris',
  });
  const ms = Date.now() - t0;

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, result.dxf, 'utf8');
  for (const image of result.images) {
    await writeFile(join(dirname(outPath), image.name), Buffer.from(await image.blob.arrayBuffer()));
  }
  await pdf.destroy();

  process.stdout.write(
    `\nWrote ${outPath} — ${(result.dxf.length / 1e6).toFixed(1)} MB, ` +
      `${result.stats.layers} layers, ${result.stats.entities.toLocaleString()} entities, ` +
      `${result.images.length} image(s), preset "${presetId}", ${ms} ms\n`,
  );
  process.stdout.write(
    `  1 page pt = ${result.stats.unitsPerPt.toPrecision(6)} ${units} (1:${scaleDenominator})\n\n`,
  );

  for (const [name, n] of Object.entries(result.stats.byLayer).sort((a, b) => b[1] - a[1])) {
    const types = Object.entries(result.stats.byLayerType[name] ?? {})
      .map(([t, c]) => `${t}x${c}`)
      .join(' ');
    process.stdout.write(`  ${name.padEnd(32)} ${String(n).padStart(7)}   ${types}\n`);
  }

  if (flag('no-check')) return;
  await validate(result, doc);
  await validateVisibility(doc, project, { ...common, images: false });

  process.stdout.write('\n');
  let failed = 0;
  for (const c of checks) {
    if (!c.ok) failed++;
    process.stdout.write(
      `  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? ` — ${c.detail}` : ''}\n`,
    );
  }
  process.stdout.write(`\n${checks.length - failed}/${checks.length} checks passed\n`);
  if (failed > 0) process.exitCode = 1;
}

/* ------------------------------------------------------------------ */
/* An independent group-code tokenizer                                 */
/* ------------------------------------------------------------------ */

interface RawScan {
  /** entity type -> count, from the ENTITIES section. */
  byType: Map<string, number>;
  /** `layer type` -> count. */
  byLayerType: Map<string, number>;
  /** Names found in the LAYER table. */
  tableLayers: string[];
  /** LAYER table record name -> every group code it carries. */
  layerRecords: Map<string, Map<number, string>>;
  sections: string[];
  imageDefs: number;
  /** First LWPOLYLINE vertex per layer, for a coordinate spot-check. */
  firstVertex: Map<string, [number, number]>;
}

/**
 * Walk the file as `(code, value)` pairs — the only thing a DXF really is — and
 * count what is in it. Deliberately shares no code with the exporter.
 */
function scanRaw(dxf: string): RawScan {
  const lines = dxf.split('\n');
  const scan: RawScan = {
    byType: new Map(),
    byLayerType: new Map(),
    tableLayers: [],
    layerRecords: new Map(),
    sections: [],
    imageDefs: 0,
    firstVertex: new Map(),
  };

  let section = '';
  let table = '';
  let entityType = '';
  let entityLayer = '';
  let pendingX: number | null = null;
  let awaitingSectionName = false;
  let awaitingTableName = false;
  let layerRecord: Map<number, string> | null = null;

  const flushEntity = (): void => {
    if (!entityType) return;
    scan.byType.set(entityType, (scan.byType.get(entityType) ?? 0) + 1);
    const key = `${entityLayer} ${entityType}`;
    scan.byLayerType.set(key, (scan.byLayerType.get(key) ?? 0) + 1);
    entityType = '';
    entityLayer = '';
  };

  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number(lines[i].trim());
    const value = lines[i + 1];
    if (!Number.isFinite(code)) continue;

    if (code === 0) {
      flushEntity();
      const kind = value.trim();
      if (kind === 'SECTION') {
        awaitingSectionName = true;
        section = '';
        continue;
      }
      if (kind === 'ENDSEC') {
        section = '';
        continue;
      }
      if (kind === 'TABLE') {
        awaitingTableName = true;
        continue;
      }
      if (kind === 'ENDTAB') {
        table = '';
        layerRecord = null;
        continue;
      }
      if (section === 'TABLES' && table === 'LAYER' && kind === 'LAYER') {
        layerRecord = new Map();
        continue;
      }
      if (section === 'OBJECTS' && kind === 'IMAGEDEF') scan.imageDefs++;
      if (section === 'ENTITIES') {
        entityType = kind;
        entityLayer = '';
        pendingX = null;
      }
      continue;
    }

    if (awaitingSectionName && code === 2) {
      section = value.trim();
      scan.sections.push(section);
      awaitingSectionName = false;
      continue;
    }
    if (awaitingTableName && code === 2) {
      table = value.trim();
      awaitingTableName = false;
      continue;
    }
    if (section === 'TABLES' && table === 'LAYER' && layerRecord) {
      if (code === 2) {
        scan.tableLayers.push(value);
        scan.layerRecords.set(value, layerRecord);
      }
      if (!layerRecord.has(code)) layerRecord.set(code, value);
      continue;
    }
    if (section === 'ENTITIES' && entityType) {
      if (code === 8) entityLayer = value;
      else if (entityType === 'LWPOLYLINE' && code === 10) pendingX = Number(value);
      else if (entityType === 'LWPOLYLINE' && code === 20 && pendingX !== null) {
        if (!scan.firstVertex.has(entityLayer)) {
          scan.firstVertex.set(entityLayer, [pendingX, Number(value)]);
        }
        pendingX = null;
      }
    }
  }
  flushEntity();
  return scan;
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

async function validate(result: DxfExportResult, doc: PlanDocument): Promise<void> {
  const { dxf, stats } = result;

  check(
    'file declares AC1032 and ends with EOF',
    dxf.includes('$ACADVER') && dxf.includes('AC1032') && dxf.trimEnd().endsWith('EOF'),
  );

  /* --- 1. raw tokenizer --- */
  const raw = scanRaw(dxf);
  check(
    'all six sections present',
    ['HEADER', 'CLASSES', 'TABLES', 'BLOCKS', 'ENTITIES', 'OBJECTS'].every((s) =>
      raw.sections.includes(s),
    ),
    raw.sections.join(', '),
  );

  const rawTotal = [...raw.byType.values()].reduce((a, b) => a + b, 0);
  check(
    'raw entity count matches the exporter',
    rawTotal === stats.entities,
    `${rawTotal.toLocaleString()} vs ${stats.entities.toLocaleString()} — ` +
      [...raw.byType.entries()].map(([t, n]) => `${t}x${n}`).join(' '),
  );

  check(
    'LAYER table holds exactly the layers the exporter named',
    sameSet(raw.tableLayers, stats.layerTable),
    `${raw.tableLayers.length} in file, ${stats.layerTable.length} expected` +
      diffSuffix(raw.tableLayers, stats.layerTable),
  );

  const rawMismatch: string[] = [];
  for (const [layer, types] of Object.entries(stats.byLayerType)) {
    for (const [type, n] of Object.entries(types)) {
      const got = raw.byLayerType.get(`${layer} ${type}`) ?? 0;
      if (got !== n) rawMismatch.push(`${layer}/${type}: ${n} != ${got}`);
    }
  }
  check(
    'raw per-layer, per-type counts match',
    rawMismatch.length === 0,
    rawMismatch.slice(0, 4).join('; ') || `${Object.keys(stats.byLayerType).length} layers`,
  );

  /* --- 2. dxf-parser --- */
  let parsed: ReturnType<DxfParser['parseSync']> = null;
  try {
    parsed = new DxfParser().parseSync(dxf);
  } catch (err) {
    check('dxf-parser parses the file', false, String(err));
    return;
  }
  check('dxf-parser parses the file', parsed != null);
  if (!parsed) return;

  const tableLayers = Object.keys(parsed.tables?.layer?.layers ?? {});
  check(
    'dxf-parser reads back the same LAYER table',
    sameSet(tableLayers, stats.layerTable),
    `${tableLayers.length} layers`,
  );

  const entities = parsed.entities ?? [];
  const counted = new Map<string, number>();
  for (const e of entities) {
    const key = `${e.layer} ${e.type}`;
    counted.set(key, (counted.get(key) ?? 0) + 1);
  }

  const mismatches: string[] = [];
  let comparable = 0;
  for (const [layer, types] of Object.entries(stats.byLayerType)) {
    for (const [type, n] of Object.entries(types)) {
      if (!DXF_PARSER_TYPES.has(type)) continue;
      comparable += n;
      const got = counted.get(`${layer} ${type}`) ?? 0;
      if (got !== n) mismatches.push(`${layer}/${type}: wrote ${n}, read ${got}`);
    }
  }
  check(
    'dxf-parser per-layer entity counts match',
    mismatches.length === 0,
    mismatches.slice(0, 4).join('; ') || `${comparable.toLocaleString()} comparable entities`,
  );

  /* Every LAYER record must carry ACI (62), true colour (420), a linetype (6)
     and a lineweight (370) — dxf-parser only surfaces some of those, so this
     goes through the raw records. */
  const incomplete: string[] = [];
  for (const [name, codes] of raw.layerRecords) {
    for (const code of [62, 420, 6, 370]) {
      if (!codes.has(code)) incomplete.push(`${name}:${code}`);
    }
  }
  check(
    'every LAYER record carries 62/420/6/370',
    incomplete.length === 0,
    incomplete.slice(0, 4).join(', ') || `${raw.layerRecords.size} records`,
  );

  /* Linetypes named by the brief must exist, whether or not this project uses
     them. */
  const ltypes = Object.keys(parsed.tables?.lineType?.lineTypes ?? {});
  check(
    'CONTINUOUS / DASHED / DOT / DASHDOT are defined',
    ['CONTINUOUS', 'DASHED', 'DOT', 'DASHDOT'].every((n) => ltypes.includes(n)),
    ltypes.join(', '),
  );

  /* --- 3. coordinates --- */
  const page = doc.pageSize;
  const u = stats.unitsPerPt;
  let vertices = 0;
  let outside = 0;
  for (const e of entities) {
    const anyE = e as unknown as { vertices?: { x: number; y: number }[]; type: string };
    if (anyE.type !== 'LWPOLYLINE' || !anyE.vertices) continue;
    for (const v of anyE.vertices) {
      vertices++;
      if (
        v.x < -1e-6 ||
        v.y < -1e-6 ||
        v.x > page.width * u + 1e-3 ||
        v.y > page.height * u + 1e-3
      ) {
        outside++;
      }
    }
    if (vertices > 300_000) break;
  }
  check(
    'polyline coordinates stay inside the page',
    outside === 0 && vertices > 0,
    `${vertices.toLocaleString()} vertices, ${outside} outside`,
  );

  /* The site boundary is a single closed polyline; its top-left corner must land
     exactly where the PDF put it, y flipped. */
  const boundaryLayer = doc.layers.find((l) => l.name.startsWith('obm'));
  if (boundaryLayer) {
    const item = doc.items.find((i) => i.layerId === boundaryLayer.id);
    const dxfName = stats.layerNames[boundaryLayer.id];
    const boundary = entities.filter((e) => e.layer === dxfName) as unknown as {
      vertices?: { x: number; y: number }[];
    }[];
    if (item && boundary[0]?.vertices) {
      const vs = boundary[0].vertices;
      const dx = Math.abs(Math.min(...vs.map((v) => v.x)) - item.bbox.x * u);
      const dy = Math.abs(Math.max(...vs.map((v) => v.y)) - (page.height - item.bbox.y) * u);
      check(
        'site boundary lands where the PDF put it',
        dx < 1e-4 && dy < 1e-4,
        `dx=${dx.toExponential(2)} dy=${dy.toExponential(2)} drawing units`,
      );
    }
  }

  /* Round-trip one known coordinate through the raw scan as well. */
  const contourLayer = doc.layers.find((l) => l.name === 'plastnice1m');
  if (contourLayer) {
    const name = stats.layerNames[contourLayer.id];
    const first = raw.firstVertex.get(name);
    const item = doc.items.find((i) => i.layerId === contourLayer.id && i.path.length > 2);
    if (first && item) {
      const expectX = item.path[1] * u;
      const expectY = (page.height - item.path[2]) * u;
      check(
        'first contour vertex round-trips',
        Math.abs(first[0] - expectX) < 1e-4 && Math.abs(first[1] - expectY) < 1e-4,
        `(${first[0].toFixed(4)}, ${first[1].toFixed(4)}) vs (${expectX.toFixed(4)}, ${expectY.toFixed(4)})`,
      );
    }
  }

  /* --- 4. the `dxf` package --- */
  const dxfModule = 'dxf';
  const dxfPkg = (await import(dxfModule)) as unknown as {
    parseString: (s: string) => {
      entities: { layer: string; type: string }[];
      tables: { layers: Record<string, unknown> };
    };
  };
  try {
    const alt = dxfPkg.parseString(dxf);
    const expected = stats.entities - (raw.byType.get('IMAGE') ?? 0);
    check(
      'the `dxf` package parses the file',
      Array.isArray(alt.entities) && alt.entities.length > 0,
      `${alt.entities.length.toLocaleString()} entities, ${Object.keys(alt.tables.layers).length} layers`,
    );
    check(
      'the `dxf` package agrees on the entity count',
      alt.entities.length === expected,
      `${alt.entities.length} vs ${expected} (IMAGE is unsupported there)`,
    );
    check(
      'the `dxf` package reads back the same layer names',
      sameSet(Object.keys(alt.tables.layers), stats.layerTable),
    );
  } catch (err) {
    check('the `dxf` package parses the file', false, String(err));
  }

  /* --- 5. the census facts from CONTRACTS.md section 8 --- */
  const trees = stats.layerTable.filter((n) => n.endsWith('__trees'));
  check('tree circles get their own sub-layer', trees.length > 0, trees.join(', '));
}

/**
 * Visibility → frozen/off, proven on its own small export: hide one layer, then
 * read the LAYER record straight out of the file and check `70 = 1` (frozen)
 * and a negative `62` (the "layer is off" convention).
 */
async function validateVisibility(
  doc: PlanDocument,
  project: Project,
  opts: DxfExportOptions,
): Promise<void> {
  const target = doc.layers.find((l) => l.name === 'objekti') ?? doc.layers[0];
  if (!target) return;
  const hiddenProject: Project = {
    ...project,
    styles: {
      ...project.styles,
      [target.id]: { ...styleFor(project, target.id), visible: false },
    },
  };
  const probe = await exportDxf(doc, hiddenProject, { ...opts, baseName: 'probe' });
  const raw = scanRaw(probe.dxf);
  const name = probe.stats.layerNames[target.id];
  const record = raw.layerRecords.get(name);
  check(
    'an invisible layer is written frozen and off',
    record?.get(70) === '1' && Number(record?.get(62) ?? 0) < 0,
    `${name}: 70=${record?.get(70) ?? '-'} 62=${record?.get(62) ?? '-'}`,
  );

  /* Rasters: one PNG, one IMAGE entity and one IMAGEDEF per textured/symbol
     layer, plus the ACAD_IMAGE_DICT that makes AutoCAD resolve them. */
  const withImages = await exportDxf(doc, project, { ...opts, images: true, baseName: 'probe' });
  const rawImages = scanRaw(withImages.dxf);
  check(
    'IMAGE entities and IMAGEDEF objects pair up',
    (rawImages.byType.get('IMAGE') ?? 0) === rawImages.imageDefs &&
      rawImages.imageDefs === withImages.images.length &&
      withImages.images.length > 0,
    `${rawImages.byType.get('IMAGE') ?? 0} IMAGE / ${rawImages.imageDefs} IMAGEDEF / ` +
      `${withImages.images.length} PNG(s): ${withImages.images.map((i) => i.name).join(', ')}`,
  );
  check(
    'ACAD_IMAGE_DICT and the IMAGE classes are registered',
    withImages.dxf.includes('ACAD_IMAGE_DICT') &&
      withImages.dxf.includes('AcDbRasterImageDefReactor') &&
      withImages.dxf.includes('RASTERVARIABLES'),
  );

  /* The colour split, checked against an *unstyled* project so it does not
     depend on which preset the harness ran: with the PDF's own colours,
     `skica hatchi` must break into the pink hatch, the three greens and the
     water (CONTRACTS.md section 8). */
  const source = await exportDxf(doc, createProject(doc, 'source'), {
    ...opts,
    images: false,
    baseName: 'probe',
  });
  const hatchi = source.stats.layerTable.filter(
    (n) => n === 'skica hatchi' || n.startsWith('skica hatchi__'),
  );
  check(
    '`skica hatchi` splits into its real colour classes',
    hatchi.length >= 5,
    hatchi.join(', '),
  );
  const pink = source.stats.byLayer['skica hatchi__d19cc7'] ?? 0;
  check(
    'the 43,642 pink hatch strokes land on one sub-layer',
    pink === 43_642,
    `${pink.toLocaleString()} entities`,
  );

  /* And the recovered-linework sub-layer, when asked for. */
  const withHidden = await exportDxf(doc, project, {
    ...opts,
    includeHiddenStrokes: true,
    baseName: 'probe',
  });
  const rawHidden = scanRaw(withHidden.dxf);
  const hiddenNames = withHidden.stats.layerTable.filter((n) => n.endsWith('__hidden'));
  const allFrozen = hiddenNames.every((n) => rawHidden.layerRecords.get(n)?.get(70) === '1');
  check(
    'includeHiddenStrokes recovers linework onto frozen sub-layers',
    hiddenNames.length > 0 && allFrozen && withHidden.stats.entities > probe.stats.entities,
    `${hiddenNames.length} sub-layers, ${withHidden.stats.entities.toLocaleString()} entities ` +
      `(vs ${probe.stats.entities.toLocaleString()} styled)`,
  );
}

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((x) => set.has(x));
}

function diffSuffix(a: string[], b: string[]): string {
  const setB = new Set(b);
  const extra = a.filter((x) => !setB.has(x));
  const setA = new Set(a);
  const missing = b.filter((x) => !setA.has(x));
  if (extra.length === 0 && missing.length === 0) return '';
  return ` — extra: [${extra.slice(0, 3).join(', ')}] missing: [${missing.slice(0, 3).join(', ')}]`;
}

main().catch((err: unknown) => {
  process.stderr.write(`${String(err)}\n`);
  process.exitCode = 1;
});
