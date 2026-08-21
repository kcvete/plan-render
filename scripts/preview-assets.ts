/**
 * Contact sheet for `src/assets` — run it, then *look at the PNG*.
 *
 *   npm run preview-assets
 *   npm run preview-assets -- --size 256 --out out/assets.png
 *
 * Every texture is drawn **tiled 2 × 2**, so a seam in the generator shows up as
 * a cross through the middle of its cell. Tree sprites are drawn over the sage
 * ground with their shadow offset south-east, the way the engine will composite
 * them.
 *
 * This runs under plain Node (`tsx`) with no browser and no canvas: the asset
 * generators expose DOM-free `*Data()` cores that return raw RGBA buffers, and
 * the PNG writer at the bottom of this file is ~60 lines of `zlib` + CRC32.
 *
 * It also prints a numeric **seam score** per texture: the mean absolute
 * difference across the wrap edge divided by the mean difference between
 * ordinary neighbouring pixels. A seamless tile scores ≈ 1.0; a visible seam
 * scores well above 2.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

import type { TextureId } from '../src/types.ts';
import { TEXTURE_IDS, TEXTURE_INFO, generateTextureData } from '../src/assets/textures.ts';
import {
  SPRITE_SET_IDS,
  generateTreeSpriteData,
  type TreeSpriteData,
} from '../src/assets/sprites.ts';
import { createImage, type RgbaImage } from '../src/assets/raster.ts';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------------ */
/* Args                                                                */
/* ------------------------------------------------------------------ */

function arg(flag: string, fallback: string): string {
  const i = process.argv.indexOf(`--${flag}`);
  return i >= 0 && process.argv[i + 1] ? (process.argv[i + 1] as string) : fallback;
}

const TILE = Number(arg('size', '256')); // texture tile edge; drawn 2x2
const SPRITE = Number(arg('sprite-size', '128'));
const VARIANTS = Number(arg('variants', '8'));
const HERO = arg('hero', 'sage') as TextureId; // shown 1:1 at full tile size
const HERO_TILE = Number(arg('hero-size', '1024'));
const HERO_WINDOW = 512;
const OUT = arg('out', 'out/assets.png');

const PAD = 16;
const LABEL_H = 26;
const COLS = 4;
const CELL = TILE * 2;

/* ------------------------------------------------------------------ */
/* Software compositing                                                */
/* ------------------------------------------------------------------ */

function fill(img: RgbaImage, r: number, g: number, b: number): void {
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = r;
    img.data[i + 1] = g;
    img.data[i + 2] = b;
    img.data[i + 3] = 255;
  }
}

/** Source-over blit, clipped to `dst`. */
function blit(dst: RgbaImage, src: RgbaImage, dx: number, dy: number, alphaMul = 1): void {
  for (let y = 0; y < src.height; y++) {
    const ty = dy + y;
    if (ty < 0 || ty >= dst.height) continue;
    for (let x = 0; x < src.width; x++) {
      const tx = dx + x;
      if (tx < 0 || tx >= dst.width) continue;
      const s = (y * src.width + x) * 4;
      const a = ((src.data[s + 3] as number) / 255) * alphaMul;
      if (a <= 0) continue;
      const d = (ty * dst.width + tx) * 4;
      dst.data[d] = (src.data[s] as number) * a + (dst.data[d] as number) * (1 - a);
      dst.data[d + 1] = (src.data[s + 1] as number) * a + (dst.data[d + 1] as number) * (1 - a);
      dst.data[d + 2] = (src.data[s + 2] as number) * a + (dst.data[d + 2] as number) * (1 - a);
      dst.data[d + 3] = 255;
    }
  }
}

/** Draw `src` repeated over a `w × h` region — the seam test. */
function tile(dst: RgbaImage, src: RgbaImage, dx: number, dy: number, w: number, h: number): void {
  for (let y = 0; y < h; y++) {
    const sy = ((y % src.height) + src.height) % src.height;
    const ty = dy + y;
    if (ty < 0 || ty >= dst.height) continue;
    for (let x = 0; x < w; x++) {
      const sx = ((x % src.width) + src.width) % src.width;
      const s = (sy * src.width + sx) * 4;
      const tx = dx + x;
      if (tx < 0 || tx >= dst.width) continue;
      const d = (ty * dst.width + tx) * 4;
      dst.data[d] = src.data[s] as number;
      dst.data[d + 1] = src.data[s + 1] as number;
      dst.data[d + 2] = src.data[s + 2] as number;
      dst.data[d + 3] = 255;
    }
  }
}

function strokeRect(
  dst: RgbaImage,
  x0: number,
  y0: number,
  w: number,
  h: number,
  rgb: [number, number, number],
): void {
  const px = (x: number, y: number): void => {
    if (x < 0 || y < 0 || x >= dst.width || y >= dst.height) return;
    const d = (y * dst.width + x) * 4;
    dst.data[d] = rgb[0];
    dst.data[d + 1] = rgb[1];
    dst.data[d + 2] = rgb[2];
    dst.data[d + 3] = 255;
  };
  for (let x = x0; x < x0 + w; x++) {
    px(x, y0);
    px(x, y0 + h - 1);
  }
  for (let y = y0; y < y0 + h; y++) {
    px(x0, y);
    px(x0 + w - 1, y);
  }
}

/** Thin dashed circle — used to show the sprite's reported `radius`. */
function strokeCircle(
  dst: RgbaImage,
  cx: number,
  cy: number,
  r: number,
  rgb: [number, number, number],
): void {
  const steps = Math.max(48, Math.round(r * 8));
  for (let i = 0; i < steps; i++) {
    if (i % 6 > 2) continue; // dashes
    const a = (i / steps) * Math.PI * 2;
    const x = Math.round(cx + Math.cos(a) * r);
    const y = Math.round(cy + Math.sin(a) * r);
    if (x < 0 || y < 0 || x >= dst.width || y >= dst.height) continue;
    const d = (y * dst.width + x) * 4;
    dst.data[d] = rgb[0];
    dst.data[d + 1] = rgb[1];
    dst.data[d + 2] = rgb[2];
    dst.data[d + 3] = 255;
  }
}

/* ------------------------------------------------------------------ */
/* 5x7 bitmap font (labels — no canvas available here)                 */
/* ------------------------------------------------------------------ */

const FONT: Record<string, string> = {
  A: '01110 10001 10001 11111 10001 10001 10001',
  B: '11110 10001 10001 11110 10001 10001 11110',
  C: '01110 10001 10000 10000 10000 10001 01110',
  D: '11110 10001 10001 10001 10001 10001 11110',
  E: '11111 10000 10000 11110 10000 10000 11111',
  F: '11111 10000 10000 11110 10000 10000 10000',
  G: '01110 10001 10000 10111 10001 10001 01111',
  H: '10001 10001 10001 11111 10001 10001 10001',
  I: '11111 00100 00100 00100 00100 00100 11111',
  J: '00111 00010 00010 00010 00010 10010 01100',
  K: '10001 10010 10100 11000 10100 10010 10001',
  L: '10000 10000 10000 10000 10000 10000 11111',
  M: '10001 11011 10101 10101 10001 10001 10001',
  N: '10001 11001 10101 10011 10001 10001 10001',
  O: '01110 10001 10001 10001 10001 10001 01110',
  P: '11110 10001 10001 11110 10000 10000 10000',
  Q: '01110 10001 10001 10001 10101 10010 01101',
  R: '11110 10001 10001 11110 10100 10010 10001',
  S: '01111 10000 10000 01110 00001 00001 11110',
  T: '11111 00100 00100 00100 00100 00100 00100',
  U: '10001 10001 10001 10001 10001 10001 01110',
  V: '10001 10001 10001 10001 10001 01010 00100',
  W: '10001 10001 10001 10101 10101 11011 10001',
  X: '10001 10001 01010 00100 01010 10001 10001',
  Y: '10001 10001 01010 00100 00100 00100 00100',
  Z: '11111 00001 00010 00100 01000 10000 11111',
  '0': '01110 10011 10101 10101 11001 10001 01110',
  '1': '00100 01100 00100 00100 00100 00100 01110',
  '2': '01110 10001 00001 00010 00100 01000 11111',
  '3': '11111 00010 00100 00010 00001 10001 01110',
  '4': '00010 00110 01010 10010 11111 00010 00010',
  '5': '11111 10000 11110 00001 00001 10001 01110',
  '6': '00110 01000 10000 11110 10001 10001 01110',
  '7': '11111 00001 00010 00100 01000 01000 01000',
  '8': '01110 10001 10001 01110 10001 10001 01110',
  '9': '01110 10001 10001 01111 00001 00010 01100',
  '-': '00000 00000 00000 11111 00000 00000 00000',
  '.': '00000 00000 00000 00000 00000 01100 01100',
  ':': '00000 01100 01100 00000 01100 01100 00000',
  '/': '00001 00010 00010 00100 01000 01000 10000',
  '(': '00010 00100 01000 01000 01000 00100 00010',
  ')': '01000 00100 00010 00010 00010 00100 01000',
  '+': '00000 00100 00100 11111 00100 00100 00000',
  '*': '00000 10101 01110 11111 01110 10101 00000',
};

function drawText(
  dst: RgbaImage,
  text: string,
  x0: number,
  y0: number,
  scale: number,
  rgb: [number, number, number],
): number {
  let cx = x0;
  for (const raw of text.toUpperCase()) {
    if (raw === ' ') {
      cx += 3 * scale;
      continue;
    }
    const glyph = FONT[raw];
    if (glyph) {
      const rows = glyph.split(' ');
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r] as string;
        for (let c = 0; c < row.length; c++) {
          if (row[c] !== '1') continue;
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              const x = cx + c * scale + sx;
              const y = y0 + r * scale + sy;
              if (x < 0 || y < 0 || x >= dst.width || y >= dst.height) continue;
              const d = (y * dst.width + x) * 4;
              dst.data[d] = rgb[0];
              dst.data[d + 1] = rgb[1];
              dst.data[d + 2] = rgb[2];
              dst.data[d + 3] = 255;
            }
          }
        }
      }
    }
    cx += 6 * scale;
  }
  return cx - x0;
}

/* ------------------------------------------------------------------ */
/* Seam metric                                                         */
/* ------------------------------------------------------------------ */

interface SeamScore {
  x: number;
  y: number;
}

/**
 * Mean |Δ| across the wrap edge, normalised by the mean |Δ| between ordinary
 * neighbours. ≈1 means the tile's edge is statistically indistinguishable from
 * its interior — i.e. seamless.
 */
function seamScore(img: RgbaImage): SeamScore {
  const { width: w, height: h, data } = img;
  const lum = (i: number): number =>
    0.299 * (data[i * 4] as number) +
    0.587 * (data[i * 4 + 1] as number) +
    0.114 * (data[i * 4 + 2] as number);

  let wrapX = 0;
  let innerX = 0;
  for (let y = 0; y < h; y++) {
    wrapX += Math.abs(lum(y * w + w - 1) - lum(y * w));
    for (let x = 0; x < w - 1; x++) innerX += Math.abs(lum(y * w + x) - lum(y * w + x + 1));
  }
  wrapX /= h;
  innerX /= h * (w - 1);

  let wrapY = 0;
  let innerY = 0;
  for (let x = 0; x < w; x++) {
    wrapY += Math.abs(lum((h - 1) * w + x) - lum(x));
    for (let y = 0; y < h - 1; y++) innerY += Math.abs(lum(y * w + x) - lum((y + 1) * w + x));
  }
  wrapY /= w;
  innerY /= w * (h - 1);

  return { x: innerX > 1e-6 ? wrapX / innerX : 1, y: innerY > 1e-6 ? wrapY / innerY : 1 };
}

/* ------------------------------------------------------------------ */
/* Sheet                                                               */
/* ------------------------------------------------------------------ */

const INK: [number, number, number] = [34, 38, 34];
const DIM: [number, number, number] = [120, 126, 116];
const RULE: [number, number, number] = [206, 208, 198];

async function main(): Promise<void> {
  const t0 = Date.now();

  console.log(`generating ${TEXTURE_IDS.length} textures at ${TILE}px…`);
  const textures = TEXTURE_IDS.map((id) => ({
    id,
    info: TEXTURE_INFO.find((t) => t.id === id)!,
    img: generateTextureData({ kind: id, seed: 0x50a1, size: TILE }),
  }));

  console.log(`generating sprites (${VARIANTS} variants x ${SPRITE_SET_IDS.length} sets)…`);
  const spriteRows: { set: string; sprites: TreeSpriteData[] }[] = SPRITE_SET_IDS.map((set) => ({
    set,
    sprites: generateTreeSpriteData({ set, seed: 0x7ee5, size: SPRITE, count: VARIANTS }),
  }));

  /* --- layout ------------------------------------------------------ */
  const rows = Math.ceil(textures.length / COLS);
  const sheetW = COLS * CELL + (COLS + 1) * PAD;
  const texH = rows * (CELL + LABEL_H) + (rows + 1) * PAD;
  const spriteRowH = SPRITE + LABEL_H + PAD;
  const spriteH = spriteRows.length * spriteRowH + PAD * 2;
  const heroH = HERO_WINDOW + LABEL_H + PAD * 2;
  const headerH = 52;
  const sheetH = headerH + texH + heroH + spriteH + PAD;

  const sheet = createImage(sheetW, sheetH);
  fill(sheet, 246, 245, 240);

  drawText(sheet, 'PLAN RENDER - PROCEDURAL ASSETS', PAD, 14, 3, INK);
  drawText(
    sheet,
    `EACH TEXTURE TILED 2X2 (${TILE}PX TILE) - LOOK FOR SEAMS AT THE CELL MIDLINES`,
    PAD,
    36,
    1,
    DIM,
  );

  /* --- textures ---------------------------------------------------- */
  const scores: string[] = [];
  textures.forEach((t, i) => {
    const col = i % COLS;
    const row = Math.floor(i / COLS);
    const x = PAD + col * (CELL + PAD);
    const y = headerH + PAD + row * (CELL + LABEL_H + PAD);

    tile(sheet, t.img, x, y, CELL, CELL);
    strokeRect(sheet, x - 1, y - 1, CELL + 2, CELL + 2, RULE);

    const s = seamScore(t.img);
    scores.push(`${t.id.padEnd(13)} seam x=${s.x.toFixed(2)}  y=${s.y.toFixed(2)}`);

    drawText(sheet, t.info.label, x, y + CELL + 7, 2, INK);
    drawText(
      sheet,
      `${t.id}  SEAM ${s.x.toFixed(2)}/${s.y.toFixed(2)}`,
      x + t.info.label.length * 12 + 12,
      y + CELL + 10,
      1,
      DIM,
    );
  });

  /* --- hero: 1:1 crop across the tile seam --------------------------- */
  // The grid cells above are small tiles. This panel renders the hero texture
  // at its production size and shows an unscaled window centred on the point
  // where four copies meet, so both the seam and the real pixel detail are
  // visible at 1:1 rather than through a downscale.
  console.log(`generating hero '${HERO}' at ${HERO_TILE}px…`);
  const heroImg = generateTextureData({ kind: HERO, seed: 0x50a1, size: HERO_TILE });
  const heroY = headerH + texH + PAD;
  const heroX = PAD;
  for (let y = 0; y < HERO_WINDOW; y++) {
    const sYy = ((y - HERO_WINDOW / 2) % heroImg.height + heroImg.height) % heroImg.height;
    for (let x = 0; x < HERO_WINDOW; x++) {
      const sXx = ((x - HERO_WINDOW / 2) % heroImg.width + heroImg.width) % heroImg.width;
      const s = (sYy * heroImg.width + sXx) * 4;
      const d = ((heroY + y) * sheetW + heroX + x) * 4;
      sheet.data[d] = heroImg.data[s] as number;
      sheet.data[d + 1] = heroImg.data[s + 1] as number;
      sheet.data[d + 2] = heroImg.data[s + 2] as number;
      sheet.data[d + 3] = 255;
    }
  }
  strokeRect(sheet, heroX - 1, heroY - 1, HERO_WINDOW + 2, HERO_WINDOW + 2, RULE);
  // Also written on its own, so the window can be inspected without the sheet
  // being downscaled around it.
  const heroCrop = createImage(HERO_WINDOW, HERO_WINDOW);
  for (let y = 0; y < HERO_WINDOW; y++) {
    for (let x = 0; x < HERO_WINDOW; x++) {
      const s = ((heroY + y) * sheetW + heroX + x) * 4;
      const d = (y * HERO_WINDOW + x) * 4;
      heroCrop.data[d] = sheet.data[s] as number;
      heroCrop.data[d + 1] = sheet.data[s + 1] as number;
      heroCrop.data[d + 2] = sheet.data[s + 2] as number;
      heroCrop.data[d + 3] = 255;
    }
  }
  drawText(sheet, `${HERO} 1:1`, heroX, heroY + HERO_WINDOW + 7, 2, INK);
  drawText(
    sheet,
    `${HERO_TILE}PX TILE - WINDOW CENTRED ON THE WRAP CORNER - ANY SEAM WOULD CROSS THE MIDDLE`,
    heroX + 90,
    heroY + HERO_WINDOW + 10,
    1,
    DIM,
  );

  /* --- sprites ------------------------------------------------------ */
  const sage = textures.find((t) => t.id === 'sage')!.img;
  let sy = headerH + texH + heroH + PAD;
  drawText(sheet, 'TREE SPRITES ON SAGE GROUND - SHADOW OFFSET SE - DASHED RING = REPORTED RADIUS', PAD, sy - 12, 1, DIM);

  for (const row of spriteRows) {
    const bandW = sheetW - PAD * 2;
    tile(sheet, sage, PAD, sy, bandW, SPRITE);
    strokeRect(sheet, PAD - 1, sy - 1, bandW + 2, SPRITE + 2, RULE);

    row.sprites.forEach((sp, i) => {
      const x = PAD + PAD + i * (SPRITE + PAD);
      if (x + SPRITE > PAD + bandW) return;
      const off = Math.round(SPRITE * 0.075);
      blit(sheet, sp.shadow, x + off, sy + off);
      blit(sheet, sp.canopy, x, sy);
      if (i === row.sprites.length - 1 || x + SPRITE * 2 + PAD > PAD + bandW) {
        strokeCircle(sheet, x + SPRITE / 2, sy + SPRITE / 2, sp.radius, [250, 240, 120]);
      }
    });

    drawText(sheet, row.set, PAD, sy + SPRITE + 7, 2, INK);
    drawText(
      sheet,
      `${row.sprites.length} VARIANTS  ${SPRITE}PX  R=${row.sprites[0]!.radius.toFixed(1)}`,
      PAD + row.set.length * 12 + 12,
      sy + SPRITE + 10,
      1,
      DIM,
    );
    sy += spriteRowH;
  }

  /* --- write -------------------------------------------------------- */
  const outPath = resolve(projectRoot, OUT);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, encodePng(sheet));
  const heroPath = outPath.replace(/\.png$/, '-hero.png');
  await writeFile(heroPath, encodePng(heroCrop));

  console.log('\nseam scores (1.00 = wrap edge indistinguishable from interior):');
  for (const line of scores) console.log(`  ${line}`);
  console.log(`\nwrote ${outPath} (${sheetW}x${sheetH}) in ${Date.now() - t0}ms`);
  console.log(`wrote ${heroPath} (${HERO_WINDOW}x${HERO_WINDOW}, 1:1 across the wrap corner)`);
}

/* ------------------------------------------------------------------ */
/* Minimal PNG writer (zlib + CRC32)                                   */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = (CRC_TABLE[(c ^ (buf[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function encodePng(img: RgbaImage): Buffer {
  const { width, height, data } = img;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    Buffer.from(data.buffer, y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

await main();
