/**
 * A minimal — but structurally complete — AutoCAD 2018 (`AC1032`) ASCII DXF
 * writer.
 *
 * Scope is deliberately narrow: this exists to serialise what
 * {@link file://./dxfExport.ts} produces out of a `PlanDocument`, i.e. layers,
 * polylines, solid hatches, circles, splines, text and raster images. It is not
 * a general DXF library.
 *
 * What "structurally complete" buys us: real handles on every record, owner
 * back-pointers (`330`), the `BLOCK_RECORD` / `*Model_Space` pair every R13+
 * reader expects, the `CLASSES` records `IMAGE` needs, and a proper `OBJECTS`
 * section holding the image dictionary. Files that skip those load in lenient
 * parsers and get rejected by AutoCAD; this one aims at both.
 *
 * ### Conventions
 *
 * * **Group codes are written as `code\nvalue\n`** with a 0-padded, right-
 *   aligned 3-char code, which is what every DXF in the wild looks like and
 *   what strict tokenizers key on.
 * * **Reals are emitted with fixed precision** (`REAL_DP`) so a file is
 *   byte-stable for the same input — the same determinism rule the renderer
 *   follows.
 * * **Handles are hex, allocated in one sequence.** They are handed out when a
 *   record is *added* rather than when it is written, because owners and
 *   reactors need to reference each other before either has been serialised.
 *
 * Colour is written twice on purpose: `62` (nearest ACI index) for readers that
 * only understand the 255-colour palette, and `420` (24-bit true colour) which
 * wins wherever it is supported.
 */

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

/**
 * Decimal places used for every real number.
 *
 * Six is chosen against the units this exporter emits: at 1:500 in metres that
 * is a micron, at 1:1 in millimetres a nanometre — orders below any CAD
 * tolerance — while trimming roughly a tenth off a file that is mostly digits.
 */
const REAL_DP = 6;

/** `$INSUNITS` values we use. */
export const INSUNITS = { millimeters: 4, meters: 6 } as const;

/**
 * The valid `370` lineweight values, in 1/100 mm. DXF does not store an
 * arbitrary width here — anything else is rejected or snapped by the reader, so
 * {@link snapLineweight} does the snapping up front.
 */
export const LINEWEIGHTS: readonly number[] = [
  0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200,
  211,
];

/** `370` sentinel values. */
export const LW_BYLAYER = -1;
export const LW_BYBLOCK = -2;
export const LW_DEFAULT = -3;

/**
 * The AutoCAD Color Index palette, `0xRRGGBB` per index (0..255).
 * Index 0 is `BYBLOCK` and 256 is `BYLAYER`; both are placeholders here.
 */
export const ACI_PALETTE: readonly number[] = [
  0x000000, 0xff0000, 0xffff00, 0x00ff00, 0x00ffff, 0x0000ff, 0xff00ff, 0xffffff,
  0x414141, 0x808080, 0xff0000, 0xffaaaa, 0xbd0000, 0xbd7e7e, 0x810000, 0x815656,
  0x680000, 0x684545, 0x4f0000, 0x4f3535, 0xff3f00, 0xffbfaa, 0xbd2e00, 0xbd8d7e,
  0x810000, 0x815656, 0x681f00, 0x684545, 0x4f1800, 0x4f3535, 0xff7f00, 0xffd4aa,
  0xbd5e00, 0xbd9d7e, 0x814000, 0x816b56, 0x683400, 0x685645, 0x4f2700, 0x4f4235,
  0xffbf00, 0xffeaaa, 0xbd8d00, 0xbdad7e, 0x816000, 0x817656, 0x684e00, 0x686045,
  0x4f3c00, 0x4f4935, 0xffff00, 0xffffaa, 0xbdbd00, 0xbdbd7e, 0x818100, 0x818156,
  0x686800, 0x686845, 0x4f4f00, 0x4f4f35, 0xbfff00, 0xeaffaa, 0x8dbd00, 0xadbd7e,
  0x608100, 0x768156, 0x4e6800, 0x606845, 0x3c4f00, 0x494f35, 0x7fff00, 0xd4ffaa,
  0x5ebd00, 0x9dbd7e, 0x408100, 0x6b8156, 0x346800, 0x566845, 0x274f00, 0x424f35,
  0x3fff00, 0xbfffaa, 0x2ebd00, 0x8dbd7e, 0x208100, 0x5b8156, 0x1a6800, 0x4a6845,
  0x144f00, 0x384f35, 0x00ff00, 0xaaffaa, 0x00bd00, 0x7ebd7e, 0x008100, 0x568156,
  0x006800, 0x456845, 0x004f00, 0x354f35, 0x00ff3f, 0xaaffbf, 0x00bd2e, 0x7ebd8d,
  0x008120, 0x56815b, 0x00681a, 0x45684a, 0x004f14, 0x354f38, 0x00ff7f, 0xaaffd4,
  0x00bd5e, 0x7ebd9d, 0x008140, 0x56816b, 0x006834, 0x456856, 0x004f27, 0x354f42,
  0x00ffbf, 0xaaffea, 0x00bd8d, 0x7ebdad, 0x008160, 0x568176, 0x00684e, 0x456860,
  0x004f3c, 0x354f49, 0x00ffff, 0xaaffff, 0x00bdbd, 0x7ebdbd, 0x008181, 0x568181,
  0x006868, 0x456868, 0x004f4f, 0x354f4f, 0x00bfff, 0xaaeaff, 0x008dbd, 0x7eadbd,
  0x006081, 0x567681, 0x004e68, 0x456068, 0x003c4f, 0x35494f, 0x007fff, 0xaad4ff,
  0x005ebd, 0x7e9dbd, 0x004081, 0x566b81, 0x003468, 0x455668, 0x00274f, 0x35424f,
  0x003fff, 0xaabfff, 0x002ebd, 0x7e8dbd, 0x002081, 0x565b81, 0x001a68, 0x454a68,
  0x00144f, 0x35384f, 0x0000ff, 0xaaaaff, 0x0000bd, 0x7e7ebd, 0x000081, 0x565681,
  0x000068, 0x454568, 0x00004f, 0x35354f, 0x3f00ff, 0xbfaaff, 0x2e00bd, 0x8d7ebd,
  0x200081, 0x5b5681, 0x1a0068, 0x4a4568, 0x14004f, 0x38354f, 0x7f00ff, 0xd4aaff,
  0x5e00bd, 0x9d7ebd, 0x400081, 0x6b5681, 0x340068, 0x564568, 0x27004f, 0x42354f,
  0xbf00ff, 0xeaaaff, 0x8d00bd, 0xad7ebd, 0x600081, 0x765681, 0x4e0068, 0x604568,
  0x3c004f, 0x49354f, 0xff00ff, 0xffaaff, 0xbd00bd, 0xbd7ebd, 0x810081, 0x815681,
  0x680068, 0x684568, 0x4f004f, 0x4f354f, 0xff00bf, 0xffaaea, 0xbd008d, 0xbd7ead,
  0x810060, 0x815676, 0x68004e, 0x684560, 0x4f003c, 0x4f3549, 0xff007f, 0xffaad4,
  0xbd005e, 0xbd7e9d, 0x810040, 0x81566b, 0x680034, 0x684556, 0x4f0027, 0x4f3542,
  0xff003f, 0xffaabf, 0xbd002e, 0xbd7e8d, 0x810020, 0x81565b, 0x68001a, 0x68454a,
  0x4f0014, 0x4f3538, 0x333333, 0x505050, 0x696969, 0x828282, 0xbebebe, 0xffffff,
];

/* ------------------------------------------------------------------ */
/* Colour helpers                                                      */
/* ------------------------------------------------------------------ */

/** `#rrggbb` (or `#rgb`) → `0xRRGGBB`. Returns `null` for anything else. */
export function parseHexColor(hex: string | null | undefined): number | null {
  if (!hex) return null;
  let v = hex.trim();
  if (v.startsWith('#')) v = v.slice(1);
  if (v.length === 3) v = `${v[0]}${v[0]}${v[1]}${v[1]}${v[2]}${v[2]}`;
  if (!/^[0-9a-f]{6}$/i.test(v)) return null;
  return Number.parseInt(v, 16);
}

/** `0xRRGGBB` → `#rrggbb`. */
export function hexString(rgb: number): string {
  return `#${(rgb & 0xffffff).toString(16).padStart(6, '0')}`;
}

/**
 * Nearest AutoCAD Color Index for a 24-bit colour.
 *
 * Distance is weighted towards green the way perceived brightness is
 * (2/4/1 on R/G/B) — a plain Euclidean RGB match sends the plan's greens to
 * neighbouring cyans often enough to be visible in a palette-only viewer.
 * Index 0 (`BYBLOCK`) is never returned.
 */
export function nearestAci(rgb: number): number {
  const r = (rgb >> 16) & 0xff;
  const g = (rgb >> 8) & 0xff;
  const b = rgb & 0xff;
  let best = 7;
  let bestD = Infinity;
  for (let i = 1; i < 256; i++) {
    const c = ACI_PALETTE[i];
    const dr = ((c >> 16) & 0xff) - r;
    const dg = ((c >> 8) & 0xff) - g;
    const db = (c & 0xff) - b;
    const d = 2 * dr * dr + 4 * dg * dg + db * db;
    if (d < bestD) {
      bestD = d;
      best = i;
      if (d === 0) break;
    }
  }
  return best;
}

/**
 * Encode an opacity (1 = opaque) as a DXF transparency value.
 *
 * The low byte is the alpha, and `0x02000000` marks the value as literal rather
 * than "by block" / "by layer".
 */
export function transparencyValue(opacity: number): number {
  const a = Math.round(Math.max(0, Math.min(1, opacity)) * 255);
  return 0x02000000 | a;
}

/** Snap a width in 1/100 mm onto the nearest legal `370` value. */
export function snapLineweight(hundredthsMm: number): number {
  if (!Number.isFinite(hundredthsMm) || hundredthsMm < 0) return LW_DEFAULT;
  let best = LINEWEIGHTS[0];
  let bestD = Infinity;
  for (const w of LINEWEIGHTS) {
    const d = Math.abs(w - hundredthsMm);
    if (d < bestD) {
      bestD = d;
      best = w;
    }
  }
  return best;
}

/* ------------------------------------------------------------------ */
/* Names                                                               */
/* ------------------------------------------------------------------ */

/**
 * Characters DXF forbids in a symbol-table name (layer, linetype, style…).
 * Spaces are legal in a DXF name and are kept, so a layer stays readable.
 */
const BAD_NAME_CHARS = /[<>/\\":;?*|=`]/g;

/** Make `name` legal as a DXF symbol-table name (layer, linetype, …). */
export function sanitizeName(name: string, fallback = 'LAYER'): string {
  const cleaned = name.replace(BAD_NAME_CHARS, '_').trim();
  const out = cleaned.length === 0 ? fallback : cleaned;
  return out.length > 255 ? out.slice(0, 255) : out;
}

/* ------------------------------------------------------------------ */
/* Record definitions                                                  */
/* ------------------------------------------------------------------ */

export interface DxfLineTypeDef {
  name: string;
  description: string;
  /**
   * Dash/gap run lengths in *drawing units*: positive = pen down, negative =
   * pen up, `0` = a dot. Empty means a solid line.
   */
  pattern: readonly number[];
}

export interface DxfLayerDef {
  name: string;
  /** 24-bit true colour, `0xRRGGBB`. */
  trueColor: number;
  /** Nearest ACI. Derived from `trueColor` when omitted. */
  aci?: number;
  /** Name of an entry in the LTYPE table. Default `CONTINUOUS`. */
  lineType?: string;
  /** `370` value in 1/100 mm, or one of the `LW_*` sentinels. */
  lineWeight?: number;
  /** 0..1, where 1 is fully opaque. */
  opacity?: number;
  /** Hidden layers are written frozen **and** off, so every reader hides them. */
  hidden?: boolean;
  plot?: boolean;
}

/** Fields every entity can carry. */
export interface DxfEntityBase {
  layer: string;
  /** Overrides the layer colour when set. */
  trueColor?: number;
  aci?: number;
  lineType?: string;
  lineWeight?: number;
  /** 0..1; omitted (= BYLAYER) when undefined. */
  opacity?: number;
}

export interface DxfPoint {
  x: number;
  y: number;
}

export interface DxfPolyline extends DxfEntityBase {
  type: 'LWPOLYLINE';
  points: readonly DxfPoint[];
  closed: boolean;
}

export interface DxfHatchLoop {
  points: readonly DxfPoint[];
}

export interface DxfHatch extends DxfEntityBase {
  type: 'HATCH';
  loops: readonly DxfHatchLoop[];
  /**
   * `75`: 0 = odd-parity ("normal"), 1 = outermost only, 2 = ignore islands.
   * Odd parity is the closest DXF gets to PDF's even-odd winding rule.
   */
  style?: 0 | 1 | 2;
}

export interface DxfCircle extends DxfEntityBase {
  type: 'CIRCLE';
  cx: number;
  cy: number;
  r: number;
}

export interface DxfText extends DxfEntityBase {
  type: 'TEXT';
  x: number;
  y: number;
  height: number;
  text: string;
  /** Baseline rotation in degrees, CCW — DXF group `50`. */
  rotation?: number;
  /** The run's glyph transform mirrors it; DXF calls that "backward" text. */
  mirrored?: boolean;
}

export interface DxfMText extends DxfEntityBase {
  type: 'MTEXT';
  x: number;
  y: number;
  height: number;
  text: string;
  rotation?: number;
  /** Wrap width in drawing units; `0` disables wrapping. */
  width?: number;
}

export interface DxfSpline extends DxfEntityBase {
  type: 'SPLINE';
  /** Control points; `degree + 1` of them per Bézier segment. */
  controlPoints: readonly DxfPoint[];
  degree: number;
  knots: readonly number[];
  closed?: boolean;
}

export interface DxfImage extends DxfEntityBase {
  type: 'IMAGE';
  /** Handle returned by {@link DxfWriter.addImageDef}. */
  imageDef: string;
  /** Lower-left corner of the image, in drawing units. */
  insert: DxfPoint;
  /** Width of one image pixel along U / V, in drawing units. */
  u: DxfPoint;
  v: DxfPoint;
  /** Image size in pixels. */
  pixelWidth: number;
  pixelHeight: number;
  /** 0..100; DXF stores image fade, not opacity, for rasters. */
  fade?: number;
}

export type DxfEntity =
  | DxfPolyline
  | DxfHatch
  | DxfCircle
  | DxfText
  | DxfMText
  | DxfSpline
  | DxfImage;

export interface DxfImageDefSpec {
  /** Path written into the file. Readers resolve it relative to the DXF. */
  path: string;
  pixelWidth: number;
  pixelHeight: number;
  /** Size of one pixel in drawing units — the reader's default placement. */
  unitsPerPixelX: number;
  unitsPerPixelY: number;
}

export interface DxfWriterOptions {
  /** `$INSUNITS`. See {@link INSUNITS}. */
  insUnits: number;
  extMin?: DxfPoint;
  extMax?: DxfPoint;
  /** Written into a `999` comment at the top of the file. */
  comment?: string;
}

/* ------------------------------------------------------------------ */
/* Writer                                                              */
/* ------------------------------------------------------------------ */

interface ImageDefRecord extends DxfImageDefSpec {
  handle: string;
  /** Dictionary key. */
  key: string;
  reactors: string[];
}

/**
 * Accumulates tables, entities and objects, then serialises the whole file.
 *
 * Usage is add-then-`build`: nothing is serialised until {@link build} runs, so
 * handles can be handed out eagerly and referenced in any direction.
 */
export class DxfWriter {
  private readonly opts: DxfWriterOptions;
  private readonly out: string[] = [];

  private nextHandle = 0x100;

  private readonly lineTypes = new Map<string, DxfLineTypeDef & { handle: string }>();
  private readonly layers = new Map<string, DxfLayerDef & { handle: string }>();
  private readonly entities: { entity: DxfEntity; handle: string }[] = [];
  private readonly imageDefs: ImageDefRecord[] = [];

  /* Fixed-ish handles for the singleton records. */
  private readonly hBlockRecordTable = this.handle();
  private readonly hModelRecord = this.handle();
  private readonly hPaperRecord = this.handle();
  private readonly hModelBlock = this.handle();
  private readonly hModelEnd = this.handle();
  private readonly hPaperBlock = this.handle();
  private readonly hPaperEnd = this.handle();
  private readonly hRootDict = this.handle();
  private readonly hGroupDict = this.handle();
  private readonly hImageDict = this.handle();
  private readonly hRasterVars = this.handle();

  constructor(opts: DxfWriterOptions) {
    this.opts = opts;
    // The three linetypes every DXF is expected to name.
    this.addLineType({ name: 'ByBlock', description: '', pattern: [] });
    this.addLineType({ name: 'ByLayer', description: '', pattern: [] });
    this.addLineType({ name: 'CONTINUOUS', description: 'Solid line', pattern: [] });
  }

  /** Allocate the next handle, as uppercase hex. */
  handle(): string {
    const h = this.nextHandle++;
    return h.toString(16).toUpperCase();
  }

  /* --- tables ------------------------------------------------------- */

  /** Register a linetype. Re-registering an existing name is a no-op. */
  addLineType(def: DxfLineTypeDef): string {
    const key = def.name.toUpperCase();
    const existing = this.lineTypes.get(key);
    if (existing) return existing.name;
    const record = { ...def, handle: this.handle() };
    this.lineTypes.set(key, record);
    return record.name;
  }

  hasLineType(name: string): boolean {
    return this.lineTypes.has(name.toUpperCase());
  }

  lineTypePattern(name: string): readonly number[] | null {
    return this.lineTypes.get(name.toUpperCase())?.pattern ?? null;
  }

  /** Register a layer. Re-registering an existing name is a no-op. */
  addLayer(def: DxfLayerDef): string {
    const key = def.name.toUpperCase();
    const existing = this.layers.get(key);
    if (existing) return existing.name;
    this.layers.set(key, { ...def, handle: this.handle() });
    return def.name;
  }

  hasLayer(name: string): boolean {
    return this.layers.has(name.toUpperCase());
  }

  get layerCount(): number {
    // +1 for layer `0`, which `build` always emits.
    return this.layers.size + 1;
  }

  get entityCount(): number {
    return this.entities.length;
  }

  /** Every name that will appear in the LAYER table, `0` first. */
  layerNames(): string[] {
    return ['0', ...[...this.layers.values()].map((l) => l.name)];
  }

  /* --- objects ------------------------------------------------------ */

  /** Register an `IMAGEDEF` and return its handle (for `DxfImage.imageDef`). */
  addImageDef(spec: DxfImageDefSpec, key?: string): string {
    const record: ImageDefRecord = {
      ...spec,
      handle: this.handle(),
      key: key ?? `IMG${this.imageDefs.length}`,
      reactors: [],
    };
    this.imageDefs.push(record);
    return record.handle;
  }

  /* --- entities ----------------------------------------------------- */

  addEntity(entity: DxfEntity): string {
    const handle = this.handle();
    this.entities.push({ entity, handle });
    if (entity.type === 'IMAGE') {
      const def = this.imageDefs.find((d) => d.handle === entity.imageDef);
      // Each IMAGE needs its own reactor, and the IMAGEDEF has to point back at
      // every one of them or AutoCAD treats the raster as unreferenced.
      if (def) def.reactors.push(this.handle());
    }
    return handle;
  }

  /* --- serialisation ------------------------------------------------ */

  build(): string {
    this.out.length = 0;
    if (this.opts.comment) this.g(999, this.opts.comment);
    this.header();
    this.classes();
    this.tables();
    this.blocks();
    this.entitiesSection();
    this.objects();
    this.g(0, 'EOF');
    return this.out.join('');
  }

  /* --- group-code primitives ---------------------------------------- */

  private g(code: number, value: string | number): void {
    this.out.push(String(code).padStart(3, ' '), '\n', String(value), '\n');
  }

  private r(code: number, value: number): void {
    this.out.push(String(code).padStart(3, ' '), '\n', real(value), '\n');
  }

  private point(codeBase: number, x: number, y: number, z = 0): void {
    this.r(codeBase, x);
    this.r(codeBase + 10, y);
    this.r(codeBase + 20, z);
  }

  /* --- sections ------------------------------------------------------ */

  private header(): void {
    const { extMin, extMax } = this.opts;
    this.g(0, 'SECTION');
    this.g(2, 'HEADER');
    this.g(9, '$ACADVER');
    this.g(1, 'AC1032');
    this.g(9, '$HANDSEED');
    this.g(5, (this.nextHandle + 0x100).toString(16).toUpperCase());
    // A reader decides how to decode `2` (symbol-table name) and `1` (text)
    // groups from `$DWGCODEPAGE` *together with* `$ACADVER`: the "R2007+ is
    // UTF-8" branch only opens once the variable is present at all. Without it
    // the default (cp1252) is used and every 2-byte UTF-8 sequence — every
    // č/š/ž in this Slovenian sample, layer `območje` included — is decoded as
    // two Latin-1 characters. The value is conventional for R2007+, where the
    // file is UTF-8 whatever it says; its *presence* is the load-bearing part.
    this.g(9, '$DWGCODEPAGE');
    this.g(3, 'ANSI_1252');
    this.g(9, '$INSUNITS');
    this.g(70, this.opts.insUnits);
    this.g(9, '$MEASUREMENT');
    this.g(70, 1); // metric
    this.g(9, '$LUNITS');
    this.g(70, 2); // decimal
    this.g(9, '$LUPREC');
    this.g(70, 4);
    this.g(9, '$LTSCALE');
    this.r(40, 1);
    this.g(9, '$CELTYPE');
    this.g(6, 'ByLayer');
    this.g(9, '$CECOLOR');
    this.g(62, 256);
    this.g(9, '$CELWEIGHT');
    this.g(370, LW_BYLAYER);
    this.g(9, '$LWDISPLAY');
    this.g(290, 1);
    this.g(9, '$PDMODE');
    this.g(70, 0);
    if (extMin && extMax) {
      this.g(9, '$EXTMIN');
      this.point(10, extMin.x, extMin.y, 0);
      this.g(9, '$EXTMAX');
      this.point(10, extMax.x, extMax.y, 0);
      this.g(9, '$LIMMIN');
      this.r(10, extMin.x);
      this.r(20, extMin.y);
      this.g(9, '$LIMMAX');
      this.r(10, extMax.x);
      this.r(20, extMax.y);
    }
    this.g(0, 'ENDSEC');
  }

  /**
   * `IMAGE` and friends are "proxy-capable" classes: without these records a
   * strict reader refuses to instantiate the raster entities at all.
   */
  private classes(): void {
    this.g(0, 'SECTION');
    this.g(2, 'CLASSES');
    if (this.imageDefs.length > 0) {
      const imageCount = this.entities.filter((e) => e.entity.type === 'IMAGE').length;
      this.classRecord('IMAGE', 'AcDbRasterImage', 'ISM', 127, imageCount, 0, 1);
      this.classRecord('IMAGEDEF', 'AcDbRasterImageDef', 'ISM', 0, this.imageDefs.length, 0, 0);
      this.classRecord(
        'IMAGEDEF_REACTOR',
        'AcDbRasterImageDefReactor',
        'ISM',
        1,
        imageCount,
        0,
        0,
      );
      this.classRecord('RASTERVARIABLES', 'AcDbRasterVariables', 'ISM', 0, 1, 0, 0);
    }
    this.g(0, 'ENDSEC');
  }

  private classRecord(
    dxfName: string,
    cppName: string,
    app: string,
    proxyFlags: number,
    instances: number,
    wasProxy: number,
    isEntity: number,
  ): void {
    this.g(0, 'CLASS');
    this.g(1, dxfName);
    this.g(2, cppName);
    this.g(3, app);
    this.g(90, proxyFlags);
    this.g(91, instances);
    this.g(280, wasProxy);
    this.g(281, isEntity);
  }

  private tables(): void {
    this.g(0, 'SECTION');
    this.g(2, 'TABLES');

    /* VPORT — one active viewport, sized to the drawing extents. */
    const tVport = this.handle();
    this.tableStart('VPORT', tVport, 1);
    this.g(0, 'VPORT');
    this.g(5, this.handle());
    this.g(330, tVport);
    this.g(100, 'AcDbSymbolTableRecord');
    this.g(100, 'AcDbViewportTableRecord');
    this.g(2, '*Active');
    this.g(70, 0);
    this.r(10, 0);
    this.r(20, 0);
    this.r(11, 1);
    this.r(21, 1);
    const ext = this.opts.extMax;
    this.r(12, ext ? ext.x / 2 : 0);
    this.r(22, ext ? ext.y / 2 : 0);
    this.r(13, 0);
    this.r(23, 0);
    this.r(14, 10);
    this.r(24, 10);
    this.r(15, 10);
    this.r(25, 10);
    this.r(16, 0);
    this.r(26, 0);
    this.r(36, 1);
    this.r(17, 0);
    this.r(27, 0);
    this.r(37, 0);
    this.r(40, ext ? ext.y : 100);
    this.r(41, ext && ext.y !== 0 ? ext.x / ext.y : 1);
    this.tableEndTable();

    /* LTYPE */
    const tLtype = this.handle();
    this.tableStart('LTYPE', tLtype, this.lineTypes.size);
    for (const lt of this.lineTypes.values()) {
      this.g(0, 'LTYPE');
      this.g(5, lt.handle);
      this.g(330, tLtype);
      this.g(100, 'AcDbSymbolTableRecord');
      this.g(100, 'AcDbLinetypeTableRecord');
      this.g(2, lt.name);
      this.g(70, 0);
      this.g(3, lt.description);
      this.g(72, 65); // 'A' alignment — the only one DXF defines
      this.g(73, lt.pattern.length);
      this.r(40, lt.pattern.reduce((a, b) => a + Math.abs(b), 0));
      for (const seg of lt.pattern) {
        this.r(49, seg);
        this.g(74, 0);
      }
    }
    this.tableEndTable();

    /* LAYER */
    const tLayer = this.handle();
    this.tableStart('LAYER', tLayer, this.layers.size + 1);
    this.layerRecord(tLayer, this.handle(), {
      name: '0',
      trueColor: 0x000000,
      aci: 7,
      lineType: 'CONTINUOUS',
      lineWeight: LW_DEFAULT,
    });
    for (const layer of this.layers.values()) {
      this.layerRecord(tLayer, layer.handle, layer);
    }
    this.tableEndTable();

    /* STYLE */
    const tStyle = this.handle();
    this.tableStart('STYLE', tStyle, 1);
    this.g(0, 'STYLE');
    this.g(5, this.handle());
    this.g(330, tStyle);
    this.g(100, 'AcDbSymbolTableRecord');
    this.g(100, 'AcDbTextStyleTableRecord');
    this.g(2, 'Standard');
    this.g(70, 0);
    this.r(40, 0);
    this.r(41, 1);
    this.r(50, 0);
    this.g(71, 0);
    this.r(42, 2.5);
    this.g(3, 'txt');
    this.g(4, '');
    this.tableEndTable();

    /* VIEW / UCS — empty, but readers expect the tables to exist. */
    const tView = this.handle();
    this.tableStart('VIEW', tView, 0);
    this.tableEndTable();
    const tUcs = this.handle();
    this.tableStart('UCS', tUcs, 0);
    this.tableEndTable();

    /* APPID */
    const tAppId = this.handle();
    this.tableStart('APPID', tAppId, 1);
    this.g(0, 'APPID');
    this.g(5, this.handle());
    this.g(330, tAppId);
    this.g(100, 'AcDbSymbolTableRecord');
    this.g(100, 'AcDbRegAppTableRecord');
    this.g(2, 'ACAD');
    this.g(70, 0);
    this.tableEndTable();

    /* DIMSTYLE */
    const tDim = this.handle();
    this.g(0, 'TABLE');
    this.g(2, 'DIMSTYLE');
    this.g(5, tDim);
    this.g(330, '0');
    this.g(100, 'AcDbSymbolTable');
    this.g(70, 1);
    this.g(100, 'AcDbDimStyleTable');
    this.g(71, 0);
    this.g(0, 'DIMSTYLE');
    this.g(105, this.handle());
    this.g(330, tDim);
    this.g(100, 'AcDbSymbolTableRecord');
    this.g(100, 'AcDbDimStyleTableRecord');
    this.g(2, 'Standard');
    this.g(70, 0);
    this.tableEndTable();

    /* BLOCK_RECORD */
    this.tableStart('BLOCK_RECORD', this.hBlockRecordTable, 2);
    for (const [handle, name] of [
      [this.hModelRecord, '*Model_Space'],
      [this.hPaperRecord, '*Paper_Space'],
    ] as const) {
      this.g(0, 'BLOCK_RECORD');
      this.g(5, handle);
      this.g(330, this.hBlockRecordTable);
      this.g(100, 'AcDbSymbolTableRecord');
      this.g(100, 'AcDbBlockTableRecord');
      this.g(2, name);
      this.g(70, 0);
      this.g(280, 1);
      this.g(281, 0);
    }
    this.tableEndTable();

    this.g(0, 'ENDSEC');
  }

  private layerRecord(owner: string, handle: string, layer: DxfLayerDef): void {
    const aci = layer.aci ?? nearestAci(layer.trueColor);
    this.g(0, 'LAYER');
    this.g(5, handle);
    this.g(330, owner);
    this.g(100, 'AcDbSymbolTableRecord');
    this.g(100, 'AcDbLayerTableRecord');
    this.g(2, layer.name);
    // 70 bit 1 = frozen. A negative 62 is the "layer is off" convention.
    this.g(70, layer.hidden ? 1 : 0);
    this.g(62, layer.hidden ? -aci : aci);
    this.g(420, layer.trueColor & 0xffffff);
    this.g(6, layer.lineType ?? 'CONTINUOUS');
    this.g(290, layer.plot === false ? 0 : 1);
    this.g(370, layer.lineWeight ?? LW_DEFAULT);
    this.g(390, 'F'); // plot style handle; 'F' is the conventional placeholder
    if (layer.opacity !== undefined && layer.opacity < 1) {
      // Layer transparency lives in XDATA under the `AcCmTransparency` app, not
      // in a 440 group — 440 is the *entity* code. Both are written: the XDATA
      // is what AutoCAD reads back, the 440 is what simpler readers look for.
      this.g(440, transparencyValue(layer.opacity));
      this.g(1001, 'AcCmTransparency');
      this.g(1071, transparencyValue(layer.opacity));
    }
  }

  private tableStart(name: string, handle: string, count: number): void {
    this.g(0, 'TABLE');
    this.g(2, name);
    this.g(5, handle);
    this.g(330, '0');
    this.g(100, 'AcDbSymbolTable');
    this.g(70, count);
  }

  private tableEndTable(): void {
    this.g(0, 'ENDTAB');
  }

  private blocks(): void {
    this.g(0, 'SECTION');
    this.g(2, 'BLOCKS');
    for (const [blockHandle, endHandle, recordHandle, name, flags] of [
      [this.hModelBlock, this.hModelEnd, this.hModelRecord, '*Model_Space', 0],
      [this.hPaperBlock, this.hPaperEnd, this.hPaperRecord, '*Paper_Space', 0],
    ] as const) {
      this.g(0, 'BLOCK');
      this.g(5, blockHandle);
      this.g(330, recordHandle);
      this.g(100, 'AcDbEntity');
      this.g(67, name === '*Paper_Space' ? 1 : 0);
      this.g(8, '0');
      this.g(100, 'AcDbBlockBegin');
      this.g(2, name);
      this.g(70, flags);
      this.point(10, 0, 0, 0);
      this.g(3, name);
      this.g(1, '');
      this.g(0, 'ENDBLK');
      this.g(5, endHandle);
      this.g(330, recordHandle);
      this.g(100, 'AcDbEntity');
      this.g(67, name === '*Paper_Space' ? 1 : 0);
      this.g(8, '0');
      this.g(100, 'AcDbBlockEnd');
    }
    this.g(0, 'ENDSEC');
  }

  private entitiesSection(): void {
    this.g(0, 'SECTION');
    this.g(2, 'ENTITIES');
    for (const { entity, handle } of this.entities) this.writeEntity(entity, handle);
    this.g(0, 'ENDSEC');
  }

  private common(entity: DxfEntityBase, type: string, handle: string): void {
    this.g(0, type);
    this.g(5, handle);
    this.g(330, this.hModelRecord);
    this.g(100, 'AcDbEntity');
    this.g(8, entity.layer);
    if (entity.lineType) this.g(6, entity.lineType);
    if (entity.aci !== undefined) this.g(62, entity.aci);
    if (entity.trueColor !== undefined) this.g(420, entity.trueColor & 0xffffff);
    if (entity.lineWeight !== undefined) this.g(370, entity.lineWeight);
    if (entity.opacity !== undefined && entity.opacity < 1) {
      this.g(440, transparencyValue(entity.opacity));
    }
  }

  private writeEntity(entity: DxfEntity, handle: string): void {
    switch (entity.type) {
      case 'LWPOLYLINE':
        this.common(entity, 'LWPOLYLINE', handle);
        this.g(100, 'AcDbPolyline');
        this.g(90, entity.points.length);
        this.g(70, entity.closed ? 1 : 0);
        this.r(43, 0);
        for (const p of entity.points) {
          this.r(10, p.x);
          this.r(20, p.y);
        }
        break;

      case 'HATCH': {
        this.common(entity, 'HATCH', handle);
        this.g(100, 'AcDbHatch');
        this.point(10, 0, 0, 0); // elevation
        this.r(210, 0);
        this.r(220, 0);
        this.r(230, 1);
        this.g(2, 'SOLID');
        this.g(70, 1); // solid fill
        this.g(71, 0); // non-associative
        this.g(91, entity.loops.length);
        for (const loop of entity.loops) {
          // 2 = polyline boundary, 1 = external. Island handling comes from the
          // odd-parity hatch style below rather than from these flags.
          this.g(92, 3);
          this.g(72, 0); // no bulges
          this.g(73, 1); // closed
          this.g(93, loop.points.length);
          for (const p of loop.points) {
            this.r(10, p.x);
            this.r(20, p.y);
          }
          this.g(97, 0); // no source boundary objects
        }
        this.g(75, entity.style ?? 0);
        this.g(76, 1); // predefined pattern
        this.r(47, 0.01); // pixel size
        this.g(98, 0); // no seed points
        break;
      }

      case 'CIRCLE':
        this.common(entity, 'CIRCLE', handle);
        this.g(100, 'AcDbCircle');
        this.point(10, entity.cx, entity.cy, 0);
        this.r(40, entity.r);
        break;

      case 'TEXT':
        this.common(entity, 'TEXT', handle);
        this.g(100, 'AcDbText');
        this.point(10, entity.x, entity.y, 0);
        this.r(40, entity.height);
        this.g(1, escapeText(entity.text));
        if (entity.rotation) this.r(50, entity.rotation);
        // 2 = backward. A mirrored run is one whose transform has a negative
        // determinant; without the flag it re-imports reading the wrong way.
        if (entity.mirrored) this.g(71, 2);
        this.g(7, 'Standard');
        break;

      case 'MTEXT':
        this.common(entity, 'MTEXT', handle);
        this.g(100, 'AcDbMText');
        this.point(10, entity.x, entity.y, 0);
        this.r(40, entity.height);
        this.r(41, entity.width ?? 0);
        this.g(71, 1); // attachment point: top left
        this.g(72, 1); // drawing direction: left to right
        this.g(1, escapeText(entity.text));
        this.g(7, 'Standard');
        this.r(50, entity.rotation ?? 0);
        break;

      case 'SPLINE': {
        this.common(entity, 'SPLINE', handle);
        this.g(100, 'AcDbSpline');
        this.r(210, 0);
        this.r(220, 0);
        this.r(230, 1);
        // 8 = planar, 1 = closed.
        this.g(70, 8 | (entity.closed ? 1 : 0));
        this.g(71, entity.degree);
        this.g(72, entity.knots.length);
        this.g(73, entity.controlPoints.length);
        this.g(74, 0);
        for (const k of entity.knots) this.r(40, k);
        for (const p of entity.controlPoints) this.point(10, p.x, p.y, 0);
        break;
      }

      case 'IMAGE': {
        const def = this.imageDefs.find((d) => d.handle === entity.imageDef);
        const reactor = def?.reactors[this.imageIndex(handle, def)] ?? '0';
        this.common(entity, 'IMAGE', handle);
        this.g(100, 'AcDbRasterImage');
        this.g(90, 0);
        this.point(10, entity.insert.x, entity.insert.y, 0);
        this.point(11, entity.u.x, entity.u.y, 0);
        this.point(12, entity.v.x, entity.v.y, 0);
        this.r(13, entity.pixelWidth);
        this.r(23, entity.pixelHeight);
        this.g(340, entity.imageDef);
        this.g(70, 7); // show image + show when not aligned + use clip boundary
        this.g(280, 0); // clipping off
        this.g(281, 50); // brightness
        this.g(282, 50); // contrast
        this.g(283, Math.round(entity.fade ?? 0));
        this.g(360, reactor);
        this.g(71, 1); // rectangular clip
        this.g(91, 2);
        this.r(14, -0.5);
        this.r(24, -0.5);
        this.r(14, entity.pixelWidth - 0.5);
        this.r(24, entity.pixelHeight - 0.5);
        break;
      }
    }
  }

  /** Which reactor belongs to this IMAGE — reactors are pushed in entity order. */
  private imageIndex(handle: string, def: ImageDefRecord | undefined): number {
    if (!def) return 0;
    let n = 0;
    for (const { entity, handle: h } of this.entities) {
      if (entity.type !== 'IMAGE' || entity.imageDef !== def.handle) continue;
      if (h === handle) return n;
      n++;
    }
    return 0;
  }

  private objects(): void {
    this.g(0, 'SECTION');
    this.g(2, 'OBJECTS');

    /* Root dictionary. */
    this.g(0, 'DICTIONARY');
    this.g(5, this.hRootDict);
    this.g(330, '0');
    this.g(100, 'AcDbDictionary');
    this.g(281, 1);
    this.g(3, 'ACAD_GROUP');
    this.g(350, this.hGroupDict);
    if (this.imageDefs.length > 0) {
      this.g(3, 'ACAD_IMAGE_DICT');
      this.g(350, this.hImageDict);
      this.g(3, 'ACAD_IMAGE_VARS');
      this.g(350, this.hRasterVars);
    }

    this.g(0, 'DICTIONARY');
    this.g(5, this.hGroupDict);
    this.g(330, this.hRootDict);
    this.g(100, 'AcDbDictionary');
    this.g(281, 1);

    if (this.imageDefs.length > 0) {
      this.g(0, 'DICTIONARY');
      this.g(5, this.hImageDict);
      this.g(330, this.hRootDict);
      this.g(100, 'AcDbDictionary');
      this.g(281, 1);
      for (const def of this.imageDefs) {
        this.g(3, def.key);
        this.g(350, def.handle);
      }

      for (const def of this.imageDefs) {
        this.g(0, 'IMAGEDEF');
        this.g(5, def.handle);
        this.g(330, this.hImageDict);
        this.g(100, 'AcDbRasterImageDef');
        this.g(90, 0);
        this.g(1, def.path);
        this.r(10, def.pixelWidth);
        this.r(20, def.pixelHeight);
        this.r(11, def.unitsPerPixelX);
        this.r(21, def.unitsPerPixelY);
        this.g(280, 1); // loaded
        this.g(281, 0); // resolution units: none
      }

      for (const def of this.imageDefs) {
        for (let i = 0; i < def.reactors.length; i++) {
          const owner = this.imageHandleFor(def, i);
          this.g(0, 'IMAGEDEF_REACTOR');
          this.g(5, def.reactors[i]);
          this.g(330, owner);
          this.g(100, 'AcDbRasterImageDefReactor');
          this.g(90, 2);
          this.g(330, owner);
        }
      }

      this.g(0, 'RASTERVARIABLES');
      this.g(5, this.hRasterVars);
      this.g(330, this.hRootDict);
      this.g(100, 'AcDbRasterVariables');
      this.g(90, 0);
      this.g(70, 0); // image frame off
      this.g(71, 1); // high display quality
      this.g(72, 0); // units: none
    }

    this.g(0, 'ENDSEC');
  }

  private imageHandleFor(def: ImageDefRecord, index: number): string {
    let n = 0;
    for (const { entity, handle } of this.entities) {
      if (entity.type !== 'IMAGE' || entity.imageDef !== def.handle) continue;
      if (n === index) return handle;
      n++;
    }
    return '0';
  }
}

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

/**
 * Fixed-precision real. `-0` is normalised to `0` and exponent notation is
 * avoided entirely — some readers tokenise `1e-9` as a malformed number.
 */
export function real(value: number): string {
  if (!Number.isFinite(value)) return (0).toFixed(REAL_DP);
  const v = Math.abs(value) < 1e-9 ? 0 : value;
  return v.toFixed(REAL_DP);
}

/** DXF has no escape for a newline inside a `1` group — flatten it. */
function escapeText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\P');
}
