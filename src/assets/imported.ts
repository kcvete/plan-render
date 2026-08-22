/**
 * Imported (user-supplied) textures and tree sprites.
 *
 * Everything else in `src/assets` is synthesised from a seeded hash and is
 * therefore free to live in a worker and to be regenerated at any resolution.
 * Imported art is the opposite: it is a *blob the user chose*, it has to
 * survive a reload, and two projects that use the same PNG must resolve to the
 * same thing. So it gets its own module with its own storage.
 *
 * ## Identity
 *
 * Assets are content-addressed: the id is `custom:` + the first 16 hex digits
 * of the SHA-256 of the uploaded bytes ({@link CustomAssetId}). Re-importing
 * the same file is idempotent — it updates the name/seamless mode of the
 * existing record instead of making a second copy — and a project file can
 * reference art by hash alone (see {@link embedProjectAssets} for the
 * self-contained variant).
 *
 * ## Storage
 *
 * IndexedDB (`plan-render-assets`), two object stores keyed by hash:
 *
 * | store | value |
 * | --- | --- |
 * | `textures` | original blob, a power-of-two ≤1024 tileable version, a 96 px thumbnail data URL, name, {@link SeamlessMode} |
 * | `spriteSets` | N trimmed/centred sprite blobs with per-sprite radii, a thumbnail, name, auto-shadow flag |
 *
 * The original is kept for two reasons: "Export with images" embeds the source
 * rather than our processed derivative, so a project file survives a change to
 * the tiling code; and re-importing the same file under a different
 * {@link SeamlessMode} re-tiles from it in place, because the record is keyed by
 * the *upload's* hash, not by (hash, mode).
 *
 * A synchronous in-memory index mirrors the metadata (not the pixels), because
 * the picker has to render a list and a thumbnail during a layout pass.
 * {@link loadImportedAssets} hydrates it; every mutation keeps it in step.
 *
 * ## Why this never runs in the asset worker
 *
 * `src/assetWorker.ts` exists so that a zoom which crosses a texture-size
 * bucket does not stall input while a 2048² tile is synthesised. An imported
 * texture has no synthesis step: resolving it is a `drawImage` of an already
 * decoded bitmap into a new size, which is microseconds of main-thread work and
 * (unlike the procedural recipes) GPU-accelerated. Sending it to the worker
 * would mean either duplicating the IndexedDB connection there — two writers to
 * one store, with the cache-invalidation problem that implies — or shipping the
 * blob across `postMessage` on every size bucket, which costs more than the
 * resample it would avoid. So the worker declines `custom:` ids
 * (`assetWorker.ts`) and the provider falls back to this module on the main
 * thread. Documented here because it is the one deliberate asymmetry in the
 * asset pipeline.
 */

import { setProjectAssetRestorer } from '../core/project.ts';
import type {
  CustomAssetId,
  EmbeddedSpriteSet,
  EmbeddedTexture,
  Project,
  ProjectAssets,
  SeamlessMode,
  SpriteSetRef,
  TextureRef,
  TreeSprite,
} from '../types.ts';
import { createImage, type RgbaImage } from './raster.ts';

/* ------------------------------------------------------------------ */
/* Ids                                                                 */
/* ------------------------------------------------------------------ */

export const CUSTOM_PREFIX = 'custom:';

/** True for an imported-asset id (`custom:<hash>`), texture or sprite set. */
export function isCustomId(id: string): id is CustomAssetId {
  return id.startsWith(CUSTOM_PREFIX);
}

/** The hash part of a `custom:` id, or `null` for a built-in id. */
export function hashOf(id: string): string | null {
  return isCustomId(id) ? id.slice(CUSTOM_PREFIX.length) : null;
}

function idFor(hash: string): CustomAssetId {
  return `${CUSTOM_PREFIX}${hash}`;
}

/** Edge length cap for the stored tileable version of an imported texture. */
export const MAX_TILE_SIZE = 1024;
/** Edge length the sprites of an imported set are normalised to. */
export const SPRITE_STORE_SIZE = 256;
/** Thumbnail edge, in px. */
export const THUMB_SIZE = 96;

/* ------------------------------------------------------------------ */
/* Records                                                             */
/* ------------------------------------------------------------------ */

interface TextureRecord {
  hash: string;
  name: string;
  seamless: SeamlessMode;
  size: number;
  createdAt: number;
  /** The bytes the user handed us, untouched. */
  source: Blob;
  /** Square, power-of-two, tiles under `seamless`. PNG. */
  tile: Blob;
  /** `data:image/png;base64,…`, {@link THUMB_SIZE} px. */
  thumb: string;
}

interface SpriteRecord {
  hash: string;
  name: string;
  createdAt: number;
  autoShadow: boolean;
  thumb: string;
  sprites: { image: Blob; radiusFrac: number }[];
}

/* ------------------------------------------------------------------ */
/* IndexedDB                                                           */
/* ------------------------------------------------------------------ */

const DB_NAME = 'plan-render-assets';
const DB_VERSION = 1;
const TEXTURE_STORE = 'textures';
const SPRITE_STORE = 'spriteSets';

/**
 * Node, and any browser with storage blocked, get a memory-backed store: the
 * import still works for the session, it just does not survive a reload. The
 * alternative — throwing — would take the whole panel down.
 */
const memory = {
  textures: new Map<string, TextureRecord>(),
  spriteSets: new Map<string, SpriteRecord>(),
};
let usingMemory = false;

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    if (typeof indexedDB === 'undefined') {
      usingMemory = true;
      resolve(null);
      return;
    }
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      usingMemory = true;
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(TEXTURE_STORE)) {
        db.createObjectStore(TEXTURE_STORE, { keyPath: 'hash' });
      }
      if (!db.objectStoreNames.contains(SPRITE_STORE)) {
        db.createObjectStore(SPRITE_STORE, { keyPath: 'hash' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      console.warn('plan-render: IndexedDB unavailable, imported assets are session-only');
      usingMemory = true;
      resolve(null);
    };
    request.onblocked = () => {
      usingMemory = true;
      resolve(null);
    };
  });
  return dbPromise;
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('idb: transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('idb: transaction failed'));
  });
}

function req<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('idb: request failed'));
  });
}

async function putRecord(store: string, value: TextureRecord | SpriteRecord): Promise<void> {
  const db = await openDb();
  if (!db) {
    const map = store === TEXTURE_STORE ? memory.textures : memory.spriteSets;
    (map as Map<string, typeof value>).set(value.hash, value);
    return;
  }
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).put(value);
  await txDone(tx);
}

async function getRecord<T>(store: string, hash: string): Promise<T | undefined> {
  const db = await openDb();
  if (!db) {
    return (store === TEXTURE_STORE ? memory.textures : memory.spriteSets).get(hash) as
      | T
      | undefined;
  }
  const tx = db.transaction(store, 'readonly');
  const out = await req<T>(tx.objectStore(store).get(hash) as IDBRequest<T>);
  await txDone(tx).catch(() => undefined);
  return out;
}

async function allRecords<T>(store: string): Promise<T[]> {
  const db = await openDb();
  if (!db) {
    return [...(store === TEXTURE_STORE ? memory.textures : memory.spriteSets).values()] as T[];
  }
  const tx = db.transaction(store, 'readonly');
  const out = await req<T[]>(tx.objectStore(store).getAll() as IDBRequest<T[]>);
  await txDone(tx).catch(() => undefined);
  return out;
}

async function deleteRecord(store: string, hash: string): Promise<void> {
  const db = await openDb();
  if (!db) {
    (store === TEXTURE_STORE ? memory.textures : memory.spriteSets).delete(hash);
    return;
  }
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).delete(hash);
  await txDone(tx);
}

/** True when IndexedDB was unavailable and imports live only for this session. */
export function importsAreSessionOnly(): boolean {
  return usingMemory;
}

/* ------------------------------------------------------------------ */
/* Synchronous metadata index                                          */
/* ------------------------------------------------------------------ */

const textureIndex = new Map<string, TextureRef>();
const spriteIndex = new Map<string, SpriteSetRef>();
const thumbs = new Map<string, string>();
const listeners = new Set<() => void>();

let hydration: Promise<void> | null = null;

/**
 * Broadcast name for "the imported-asset store changed".
 *
 * Dispatched on `globalThis` as well as pushed to {@link listeners} because
 * `src/engine` keeps its own texture/sprite cache and must not import
 * `src/assets` (the module boundary in `CONTRACTS.md` §1). A DOM event is the
 * one channel both sides can use without a dependency: the engine listens for
 * it in `engine/assets.ts` and evicts the `custom:` entries it is holding —
 * otherwise a texture that fell back to `sage` while its hash was unknown would
 * stay `sage` after the user imported the missing file.
 */
export const ASSETS_CHANGED_EVENT = 'plan-render:imported-assets-changed';

function emit(): void {
  for (const fn of listeners) fn();
  if (typeof globalThis.dispatchEvent === 'function') {
    globalThis.dispatchEvent(new Event(ASSETS_CHANGED_EVENT));
  }
}

/** Subscribe to import/delete/rename. Returns a disposer. */
export function onImportedAssetsChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function indexTexture(rec: TextureRecord): TextureRef {
  const ref: TextureRef = {
    id: idFor(rec.hash),
    hash: rec.hash,
    name: rec.name,
    seamless: rec.seamless,
    size: rec.size,
    createdAt: rec.createdAt,
  };
  textureIndex.set(rec.hash, ref);
  thumbs.set(ref.id, rec.thumb);
  return ref;
}

function indexSpriteSet(rec: SpriteRecord): SpriteSetRef {
  const ref: SpriteSetRef = {
    id: idFor(rec.hash),
    hash: rec.hash,
    name: rec.name,
    count: rec.sprites.length,
    createdAt: rec.createdAt,
  };
  spriteIndex.set(rec.hash, ref);
  thumbs.set(ref.id, rec.thumb);
  return ref;
}

/**
 * Read the metadata of every stored asset into the synchronous index.
 *
 * Idempotent and safe to call from anywhere; the UI calls it once on mount so
 * that the picker can list imports without an await in a layout path.
 */
export function loadImportedAssets(): Promise<void> {
  hydration ??= (async () => {
    try {
      const [tex, spr] = await Promise.all([
        allRecords<TextureRecord>(TEXTURE_STORE),
        allRecords<SpriteRecord>(SPRITE_STORE),
      ]);
      for (const rec of tex) indexTexture(rec);
      for (const rec of spr) indexSpriteSet(rec);
      emit();
    } catch (err) {
      console.warn('plan-render: could not read imported assets', err);
    }
  })();
  return hydration;
}

/** Imported textures, newest first. Synchronous — reads the hydrated index. */
export function listImportedTextures(): TextureRef[] {
  return [...textureIndex.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/** Imported sprite sets, newest first. */
export function listImportedSpriteSets(): SpriteSetRef[] {
  return [...spriteIndex.values()].sort((a, b) => b.createdAt - a.createdAt);
}

export function importedTexture(id: string): TextureRef | null {
  const hash = hashOf(id);
  return (hash && textureIndex.get(hash)) || null;
}

export function importedSpriteSet(id: string): SpriteSetRef | null {
  const hash = hashOf(id);
  return (hash && spriteIndex.get(hash)) || null;
}

/** A `data:` thumbnail for an imported id, or `null` if it is not (yet) known. */
export function importedThumbUrl(id: string): string | null {
  return thumbs.get(id) ?? null;
}

/**
 * Human label for an imported id — the stored name, or a short form of the hash
 * while the record is still being hydrated (or is missing entirely).
 */
export function importedLabel(id: string): string {
  const hash = hashOf(id);
  if (!hash) return id;
  return textureIndex.get(hash)?.name ?? spriteIndex.get(hash)?.name ?? `Imported ${hash.slice(0, 6)}`;
}

/* ------------------------------------------------------------------ */
/* Hashing                                                             */
/* ------------------------------------------------------------------ */

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const view = new Uint8Array(bytes.byteLength);
    view.set(bytes);
    const digest = await subtle.digest('SHA-256', view.buffer);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Insecure contexts (plain http on a LAN address) have no SubtleCrypto. A
  // 128-bit FNV-1a-with-mixing is not SHA-256, but it is only ever used as a
  // content address, and a collision would at worst alias two imports.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  let h3 = 0x9e3779b9;
  let h4 = 0x85ebca6b;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number;
    h1 = Math.imul(h1 ^ b, 16777619) >>> 0;
    h2 = Math.imul(h2 + b + i, 2246822519) >>> 0;
    h3 = Math.imul(h3 ^ (b + (i << 3)), 3266489917) >>> 0;
    h4 = (h4 ^ Math.imul(h1 ^ h2 ^ h3, 2654435761)) >>> 0;
  }
  return [h1, h2, h3, h4].map((h) => (h >>> 0).toString(16).padStart(8, '0')).join('');
}

async function hashBlobs(blobs: Blob[]): Promise<string> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const blob of blobs) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    parts.push(bytes);
    total += bytes.length;
  }
  const joined = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return (await sha256Hex(joined)).slice(0, 16);
}

/* ------------------------------------------------------------------ */
/* Canvas helpers                                                      */
/* ------------------------------------------------------------------ */

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

function canvasOf(width: number, height: number): AnyCanvas {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  return c;
}

function ctx2d(canvas: AnyCanvas): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D {
  const ctx = canvas.getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (!ctx) throw new Error('assets: could not acquire a 2D context');
  return ctx;
}

async function decodeBlob(blob: Blob): Promise<ImageBitmap> {
  if (typeof createImageBitmap !== 'function') {
    throw new Error('assets: image decoding needs a browser (createImageBitmap)');
  }
  return await createImageBitmap(blob);
}

async function canvasToBlob(canvas: AnyCanvas, type = 'image/png'): Promise<Blob> {
  if ('convertToBlob' in canvas) return await canvas.convertToBlob({ type });
  return await new Promise<Blob>((resolve, reject) => {
    (canvas as HTMLCanvasElement).toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('assets: toBlob failed'))),
      type,
    );
  });
}

function imageDataOf(canvas: AnyCanvas): RgbaImage {
  const ctx = ctx2d(canvas);
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return {
    width: data.width,
    height: data.height,
    data: data.data as Uint8ClampedArray<ArrayBuffer>,
  };
}

function canvasFrom(img: RgbaImage): AnyCanvas {
  const canvas = canvasOf(img.width, img.height);
  ctx2d(canvas).putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
  return canvas;
}

/** Blob → `data:` URL, without FileReader (which needs a DOM event loop turn). */
async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return `data:${blob.type || 'image/png'};base64,${btoa(binary)}`;
}

function dataUrlToBlob(url: string): Blob {
  const comma = url.indexOf(',');
  if (!url.startsWith('data:') || comma < 0) throw new Error('assets: not a data URL');
  const meta = url.slice(5, comma);
  const type = meta.split(';')[0] || 'image/png';
  const binary = atob(url.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

/* ------------------------------------------------------------------ */
/* Seamless processing                                                 */
/* ------------------------------------------------------------------ */

function pow2Clamped(n: number, max: number): number {
  const c = Math.max(64, Math.min(max, Math.round(n)));
  return 2 ** Math.round(Math.log2(c));
}

/**
 * Square, power-of-two resample of an arbitrary upload.
 *
 * The tile is square because everything downstream — the engine's
 * `TEXTURE_TILE_PT` mapping and WebGL's `REPEAT` — assumes one edge length, and
 * because a non-square power-of-two pair doubles the cache key space for no
 * visual gain. A portrait photo is therefore *stretched*, not cropped: for the
 * organic ground textures this feature exists to serve, an aspect change is
 * invisible, whereas cropping silently throws away two thirds of the image.
 */
function resampleSquare(bitmap: ImageBitmap, max = MAX_TILE_SIZE): RgbaImage {
  const size = pow2Clamped(Math.max(bitmap.width, bitmap.height), max);
  const canvas = canvasOf(size, size);
  const ctx = ctx2d(canvas);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, size, size);
  return imageDataOf(canvas);
}

/** `out(x, y) = src((x + w/2) % w, (y + h/2) % h)`. */
function offsetHalf(src: RgbaImage): RgbaImage {
  const { width: w, height: h, data } = src;
  const out = createImage(w, h);
  const hw = w >> 1;
  const hh = h >> 1;
  for (let y = 0; y < h; y++) {
    const sy = (y + hh) % h;
    for (let x = 0; x < w; x++) {
      const sx = (x + hw) % w;
      const s = (sy * w + sx) * 4;
      const d = (y * w + x) * 4;
      out.data[d] = data[s] as number;
      out.data[d + 1] = data[s + 1] as number;
      out.data[d + 2] = data[s + 2] as number;
      out.data[d + 3] = data[s + 3] as number;
    }
  }
  return out;
}

/** 1D box smooth of a per-scanline correction, so the fix has no streaks. */
function smoothRuns(values: Float32Array, n: number, channels: number, radius: number): void {
  if (radius <= 0) return;
  const out = new Float32Array(values.length);
  for (let c = 0; c < channels; c++) {
    for (let i = 0; i < n; i++) {
      let sum = 0;
      let count = 0;
      for (let k = -radius; k <= radius; k++) {
        const j = i + k;
        if (j < 0 || j >= n) continue;
        sum += values[j * channels + c] as number;
        count++;
      }
      out[i * channels + c] = sum / Math.max(1, count);
    }
  }
  values.set(out);
}

/**
 * Heal one straight seam by diffusing the mismatch away from it.
 *
 * At the seam the two sides differ by Δ; pushing `-Δ/2` into the left side and
 * `+Δ/2` into the right, with a weight that decays to zero over `band` pixels,
 * makes the two sides meet exactly while adding only a very low-frequency
 * correction — the texture's own detail is untouched. This is the 1-D case of
 * the gradient-domain "seam heal" every panorama stitcher does, and it is why
 * `'blend'` is the default mode: it hides the join without the mirror symmetry
 * that `'mirror'` imposes.
 *
 * `vertical` picks the axis: `true` heals the column seam at `x = w / 2`.
 */
function healSeam(img: RgbaImage, vertical: boolean, band: number): void {
  const { width: w, height: h, data } = img;
  const n = vertical ? h : w;
  const seam = (vertical ? w : h) >> 1;
  const step = vertical ? 1 : w; // index step across the seam
  const lineStep = vertical ? w : 1; // index step along the seam

  const delta = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const base = i * lineStep;
    const left = (base + (seam - 1) * step) * 4;
    const right = (base + seam * step) * 4;
    for (let c = 0; c < 3; c++) {
      delta[i * 3 + c] = ((data[left + c] as number) - (data[right + c] as number)) / 2;
    }
  }
  smoothRuns(delta, n, 3, Math.max(1, Math.round(n / 128)));

  const b = Math.max(2, Math.min(seam - 1, Math.round(band)));
  for (let i = 0; i < n; i++) {
    const base = i * lineStep;
    for (let k = 0; k < b; k++) {
      // 1 at the seam, 0 at the band edge, with a soft shoulder.
      const t = 1 - k / b;
      const weight = t * t * (3 - 2 * t);
      const li = (base + (seam - 1 - k) * step) * 4;
      const ri = (base + (seam + k) * step) * 4;
      for (let c = 0; c < 3; c++) {
        const d = (delta[i * 3 + c] as number) * weight;
        data[li + c] = (data[li + c] as number) - d;
        data[ri + c] = (data[ri + c] as number) + d;
      }
    }
  }

  // The levels now match; a two-pixel symmetric feather kills the last hard
  // edge left by any high-frequency mismatch.
  const feather = Math.max(1, Math.round(Math.min(w, h) / 256));
  for (let i = 0; i < n; i++) {
    const base = i * lineStep;
    for (let k = 0; k < feather; k++) {
      const t = 0.5 * (1 - k / feather);
      const li = (base + (seam - 1 - k) * step) * 4;
      const ri = (base + (seam + k) * step) * 4;
      for (let c = 0; c < 3; c++) {
        const l = data[li + c] as number;
        const r = data[ri + c] as number;
        data[li + c] = l + (r - l) * t;
        data[ri + c] = r + (l - r) * t;
      }
    }
  }
}

/** Mirror the top-left quadrant into all four — perfectly seamless, symmetric. */
function mirrorTile(src: RgbaImage): RgbaImage {
  const size = src.width;
  const half = size >> 1;
  const quarter = canvasOf(half, half);
  const qctx = ctx2d(quarter);
  qctx.imageSmoothingEnabled = true;
  qctx.imageSmoothingQuality = 'high';
  qctx.drawImage(canvasFrom(src) as CanvasImageSource, 0, 0, half, half);

  const canvas = canvasOf(size, size);
  const ctx = ctx2d(canvas);
  const q = quarter as CanvasImageSource;
  ctx.drawImage(q, 0, 0);
  ctx.save();
  ctx.translate(size, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(q, 0, 0);
  ctx.restore();
  ctx.save();
  ctx.translate(0, size);
  ctx.scale(1, -1);
  ctx.drawImage(q, 0, 0);
  ctx.restore();
  ctx.save();
  ctx.translate(size, size);
  ctx.scale(-1, -1);
  ctx.drawImage(q, 0, 0);
  ctx.restore();
  return imageDataOf(canvas);
}

/**
 * Turn an arbitrary image into a tile that repeats without a visible join.
 *
 * Exported so the import dialog can preview a mode before committing it.
 */
export function makeTileable(src: RgbaImage, mode: SeamlessMode): RgbaImage {
  if (mode === 'none') return src;
  if (mode === 'mirror') return mirrorTile(src);
  // 'blend': after the half-offset the tile border is a slice of the original
  // interior, so the wrap is exact; only the cross seam now in the middle needs
  // repairing, and repairing an interior seam cannot break the border.
  const shifted = offsetHalf(src);
  const band = Math.max(4, Math.round(src.width / 8));
  healSeam(shifted, true, band);
  healSeam(shifted, false, band);
  return shifted;
}

/**
 * A `data:` URL of what `source` would become under `mode`, without storing
 * anything — this is what the import dialog tiles 2×2 so the user can see the
 * seam (or the lack of one) before committing.
 */
export async function previewTile(
  source: Blob,
  mode: SeamlessMode,
  size = 256,
): Promise<string> {
  const bitmap = await decodeBlob(source);
  try {
    const tile = makeTileable(resampleSquare(bitmap, size), mode);
    return await blobToDataUrl(await canvasToBlob(canvasFrom(tile)));
  } finally {
    bitmap.close();
  }
}

function thumbnailUrl(img: RgbaImage, size = THUMB_SIZE): string {
  const canvas = canvasOf(size, size);
  const ctx = ctx2d(canvas);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvasFrom(img) as CanvasImageSource, 0, 0, size, size);
  if ('toDataURL' in canvas) return canvas.toDataURL('image/png');
  // OffscreenCanvas has no synchronous encoder; fall back to a DOM canvas.
  if (typeof document === 'undefined') return '';
  const dom = document.createElement('canvas');
  dom.width = size;
  dom.height = size;
  const dctx = dom.getContext('2d');
  if (!dctx) return '';
  dctx.drawImage(canvas as CanvasImageSource, 0, 0);
  return dom.toDataURL('image/png');
}

/* ------------------------------------------------------------------ */
/* Texture import                                                      */
/* ------------------------------------------------------------------ */

export interface ImportTextureOptions {
  name?: string;
  seamless?: SeamlessMode;
}

async function buildTextureRecord(
  hash: string,
  source: Blob,
  name: string,
  seamless: SeamlessMode,
): Promise<TextureRecord> {
  const bitmap = await decodeBlob(source);
  try {
    const square = resampleSquare(bitmap);
    const tile = makeTileable(square, seamless);
    return {
      hash,
      name,
      seamless,
      size: tile.width,
      createdAt: Date.now(),
      source,
      tile: await canvasToBlob(canvasFrom(tile)),
      thumb: thumbnailUrl(tile),
    };
  } finally {
    bitmap.close();
  }
}

/**
 * Import an image as a custom texture. Idempotent per content hash: re-importing
 * the same bytes updates the name / seamless mode of the existing entry.
 */
export async function importTexture(
  source: Blob,
  opts: ImportTextureOptions = {},
): Promise<TextureRef> {
  const hash = await hashBlobs([source]);
  const seamless = opts.seamless ?? 'blend';
  const name = opts.name?.trim() || `Texture ${hash.slice(0, 6)}`;
  const record = await buildTextureRecord(hash, source, name, seamless);
  const existing = textureIndex.get(hash);
  if (existing) record.createdAt = existing.createdAt;
  await putRecord(TEXTURE_STORE, record);
  textureCache.delete(idFor(hash));
  const ref = indexTexture(record);
  emit();
  return ref;
}

export async function deleteImportedTexture(id: string): Promise<void> {
  const hash = hashOf(id);
  if (!hash) return;
  await deleteRecord(TEXTURE_STORE, hash);
  textureIndex.delete(hash);
  thumbs.delete(id);
  textureCache.delete(id);
  emit();
}

/* ------------------------------------------------------------------ */
/* Texture resolution (the render path)                                */
/* ------------------------------------------------------------------ */

/** Decoded tiles, keyed by id. One entry per imported texture in use. */
const textureCache = new Map<string, Promise<ImageBitmap>>();

function tileBitmap(id: string): Promise<ImageBitmap> {
  let entry = textureCache.get(id);
  if (!entry) {
    entry = (async () => {
      await loadImportedAssets();
      const hash = hashOf(id);
      const rec = hash ? await getRecord<TextureRecord>(TEXTURE_STORE, hash) : undefined;
      if (!rec) throw new Error(`assets: imported texture "${id}" is not in this browser`);
      return await decodeBlob(rec.tile);
    })().catch((err: unknown) => {
      textureCache.delete(id);
      throw err;
    });
    textureCache.set(id, entry);
  }
  return entry;
}

/**
 * The imported-texture half of `generateTexture`: the stored tile, resampled to
 * the size the renderer asked for.
 *
 * Rejects when the id is unknown to this browser — the caller
 * (`textures.ts#generateTexture`) turns that into the built-in fallback.
 */
export async function resolveImportedTexture(id: string, size: number): Promise<ImageBitmap> {
  const tile = await tileBitmap(id);
  if (tile.width === size && tile.height === size) {
    // `createImageBitmap` of a bitmap is a cheap copy; hand out a copy rather
    // than the cached original so the engine's LRU may close what it evicts.
    return await createImageBitmap(tile);
  }
  const canvas = canvasOf(size, size);
  const ctx = ctx2d(canvas);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(tile, 0, 0, size, size);
  return await createImageBitmap(canvas as CanvasImageSource);
}

/** RGBA form of an imported tile — used for thumbnails outside a render. */
export async function resolveImportedTextureData(id: string, size: number): Promise<RgbaImage> {
  const tile = await tileBitmap(id);
  const canvas = canvasOf(size, size);
  const ctx = ctx2d(canvas);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(tile, 0, 0, size, size);
  return imageDataOf(canvas);
}

/* ------------------------------------------------------------------ */
/* Sprite import                                                       */
/* ------------------------------------------------------------------ */

export interface ImportSpriteSetOptions {
  name?: string;
  /** Synthesise a soft drop shadow from each sprite's alpha. Default `true`. */
  autoShadow?: boolean;
}

/** Opaque bounding box of an RGBA image, or `null` when it is fully transparent. */
function alphaBounds(img: RgbaImage, threshold = 8): [number, number, number, number] | null {
  let x0 = img.width;
  let y0 = img.height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      if ((img.data[(y * img.width + x) * 4 + 3] as number) <= threshold) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? null : [x0, y0, x1, y1];
}

/**
 * Trim, centre and normalise one imported sprite.
 *
 * The engine draws a sprite centred on the CAD circle and scaled so that
 * `TreeSprite.radius` px land on the circle's radius, so an imported PNG has to
 * be centred on its own art and has to report a radius. The radius is taken as
 * the *equivalent-area* radius — `sqrt(coverage / π)` — rather than half the
 * bounding box, because a ragged crown with four long branches should not claim
 * the radius of the box those branches touch.
 */
function normalizeSprite(bitmap: ImageBitmap): { image: RgbaImage; radiusFrac: number } {
  const src = canvasOf(bitmap.width, bitmap.height);
  ctx2d(src).drawImage(bitmap, 0, 0);
  const raw = imageDataOf(src);
  const bounds = alphaBounds(raw) ?? [0, 0, raw.width - 1, raw.height - 1];
  const [x0, y0, x1, y1] = bounds;
  const cw = x1 - x0 + 1;
  const ch = y1 - y0 + 1;

  const size = SPRITE_STORE_SIZE;
  const margin = 0.04;
  const fit = (size * (1 - margin * 2)) / Math.max(cw, ch);
  const dw = cw * fit;
  const dh = ch * fit;
  const canvas = canvasOf(size, size);
  const ctx = ctx2d(canvas);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, x0, y0, cw, ch, (size - dw) / 2, (size - dh) / 2, dw, dh);
  const image = imageDataOf(canvas);

  let coverage = 0;
  for (let i = 3; i < image.data.length; i += 4) coverage += (image.data[i] as number) / 255;
  const areaRadius = Math.sqrt(coverage / Math.PI);
  const half = size / 2;
  const radiusFrac = Math.max(0.3, Math.min(1, areaRadius / half));
  return { image, radiusFrac };
}

/**
 * Import one or more top-down PNGs as a custom sprite set.
 *
 * Order matters for the content hash, so the same files in the same order
 * always produce the same id.
 */
export async function importSpriteSet(
  sources: Blob[],
  opts: ImportSpriteSetOptions = {},
): Promise<SpriteSetRef> {
  if (sources.length === 0) throw new Error('assets: a sprite set needs at least one image');
  const hash = await hashBlobs(sources);
  const name = opts.name?.trim() || `Sprites ${hash.slice(0, 6)}`;
  const autoShadow = opts.autoShadow ?? true;

  const sprites: { image: Blob; radiusFrac: number }[] = [];
  let thumbSource: RgbaImage | null = null;
  for (const source of sources) {
    const bitmap = await decodeBlob(source);
    try {
      const { image, radiusFrac } = normalizeSprite(bitmap);
      thumbSource ??= image;
      sprites.push({ image: await canvasToBlob(canvasFrom(image)), radiusFrac });
    } finally {
      bitmap.close();
    }
  }

  const existing = spriteIndex.get(hash);
  const record: SpriteRecord = {
    hash,
    name,
    createdAt: existing?.createdAt ?? Date.now(),
    autoShadow,
    thumb: thumbSource ? thumbnailUrl(thumbSource) : '',
    sprites,
  };
  await putRecord(SPRITE_STORE, record);
  spriteBitmapCache.clear();
  const ref = indexSpriteSet(record);
  emit();
  return ref;
}

export async function deleteImportedSpriteSet(id: string): Promise<void> {
  const hash = hashOf(id);
  if (!hash) return;
  await deleteRecord(SPRITE_STORE, hash);
  spriteIndex.delete(hash);
  thumbs.delete(id);
  spriteBitmapCache.clear();
  emit();
}

/* ------------------------------------------------------------------ */
/* Sprite resolution (the render path)                                 */
/* ------------------------------------------------------------------ */

const spriteBitmapCache = new Map<string, Promise<TreeSprite[]>>();

/**
 * Soft ground shadow from a sprite's own alpha: blurred, squashed along y and
 * darkened. The built-in families ship a hand-built shadow; an imported PNG
 * rarely does, so we derive one that matches the silhouette.
 */
function shadowFor(image: RgbaImage): RgbaImage {
  const size = image.width;
  const out = createImage(size, size);
  const squash = 0.55;
  const radius = Math.max(1, Math.round(size / 24));
  const alpha = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    // Sample the silhouette from a vertically stretched read, so the blob is an
    // ellipse under the crown rather than a copy of it.
    const sy = Math.round((y - size / 2) / squash + size / 2);
    if (sy < 0 || sy >= size) continue;
    for (let x = 0; x < size; x++) {
      alpha[y * size + x] = (image.data[(sy * size + x) * 4 + 3] as number) / 255;
    }
  }
  // Two box passes ≈ a gaussian; cheap and good enough for a shadow.
  const tmp = new Float32Array(size * size);
  for (let pass = 0; pass < 2; pass++) {
    const src = pass === 0 ? alpha : tmp;
    const dst = pass === 0 ? tmp : alpha;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let sum = 0;
        let n = 0;
        for (let k = -radius; k <= radius; k++) {
          const xx = x + k;
          const yy = y + (pass === 0 ? 0 : k);
          const xi = pass === 0 ? xx : x;
          if (xi < 0 || xi >= size || yy < 0 || yy >= size) continue;
          sum += src[yy * size + xi] as number;
          n++;
        }
        dst[y * size + x] = sum / Math.max(1, n);
      }
    }
  }
  for (let i = 0; i < size * size; i++) {
    const a = Math.min(1, (alpha[i] as number) * 1.15);
    out.data[i * 4] = 24;
    out.data[i * 4 + 1] = 28;
    out.data[i * 4 + 2] = 20;
    out.data[i * 4 + 3] = a * 255;
  }
  return out;
}

async function spriteSetBitmaps(id: string): Promise<TreeSprite[]> {
  let entry = spriteBitmapCache.get(id);
  if (!entry) {
    entry = (async () => {
      await loadImportedAssets();
      const hash = hashOf(id);
      const rec = hash ? await getRecord<SpriteRecord>(SPRITE_STORE, hash) : undefined;
      if (!rec) throw new Error(`assets: imported sprite set "${id}" is not in this browser`);
      const empty = createImage(1, 1);
      return await Promise.all(
        rec.sprites.map(async (s) => {
          const bitmap = await decodeBlob(s.image);
          const canopyCanvas = canvasOf(bitmap.width, bitmap.height);
          ctx2d(canopyCanvas).drawImage(bitmap, 0, 0);
          const data = imageDataOf(canopyCanvas);
          bitmap.close();
          return {
            canopy: await createImageBitmap(canvasFrom(data) as CanvasImageSource),
            shadow: await createImageBitmap(
              canvasFrom(rec.autoShadow ? shadowFor(data) : empty) as CanvasImageSource,
            ),
            radius: (s.radiusFrac * data.width) / 2,
          } satisfies TreeSprite;
        }),
      );
    })().catch((err: unknown) => {
      spriteBitmapCache.delete(id);
      throw err;
    });
    spriteBitmapCache.set(id, entry);
  }
  return entry;
}

/**
 * The imported half of `generateTreeSprites`: `count` variants drawn from the
 * set, scaled to `size`. Sets with fewer images than `count` repeat in order,
 * so the engine's deterministic `pickSprite` still spreads them evenly.
 */
export async function resolveImportedSprites(
  id: string,
  size: number,
  count: number,
): Promise<TreeSprite[]> {
  const base = await spriteSetBitmaps(id);
  if (base.length === 0) throw new Error(`assets: imported sprite set "${id}" is empty`);
  const scaled = await Promise.all(
    base.map(async (s) => {
      if (s.canopy.width === size) return s;
      const scale = size / s.canopy.width;
      return {
        canopy: await resizeBitmap(s.canopy, size),
        shadow: await resizeBitmap(s.shadow, size),
        radius: s.radius * scale,
      } satisfies TreeSprite;
    }),
  );
  const out: TreeSprite[] = [];
  for (let i = 0; i < Math.max(1, count); i++) out.push(scaled[i % scaled.length] as TreeSprite);
  return out;
}

async function resizeBitmap(bitmap: ImageBitmap, size: number): Promise<ImageBitmap> {
  const canvas = canvasOf(size, size);
  const ctx = ctx2d(canvas);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, size, size);
  return await createImageBitmap(canvas as CanvasImageSource);
}

/* ------------------------------------------------------------------ */
/* Project embedding                                                   */
/* ------------------------------------------------------------------ */

/** Every `custom:` id a project mentions, in fill styles, rules and background. */
export function customIdsInProject(project: Project): { textures: string[]; sprites: string[] } {
  const textures = new Set<string>();
  const sprites = new Set<string>();
  const noteFill = (id: string | undefined): void => {
    if (id && isCustomId(id)) textures.add(id);
  };
  const noteSprite = (id: string | undefined): void => {
    if (id && isCustomId(id)) sprites.add(id);
  };
  noteFill(project.background?.textureId);
  for (const style of Object.values(project.styles ?? {})) {
    noteFill(style.fill?.textureId);
    noteSprite(style.symbols?.spriteSet);
    for (const rule of style.rules ?? []) {
      noteFill(rule.style?.fill?.textureId);
      noteSprite(rule.style?.symbols?.spriteSet);
    }
  }
  return { textures: [...textures], sprites: [...sprites] };
}

/**
 * Inline every imported asset the project references, as data URLs.
 *
 * This is what the "Export with images" checkbox produces: a project file that
 * opens with its art intact on a machine that has never seen the source PNGs.
 * Without it the file only names hashes, and an unknown hash falls back to a
 * built-in (see `parseProject`).
 */
export async function embedProjectAssets(project: Project): Promise<ProjectAssets> {
  const { textures: texIds, sprites: sprIds } = customIdsInProject(project);
  const textures: EmbeddedTexture[] = [];
  const spriteSets: EmbeddedSpriteSet[] = [];

  for (const id of texIds) {
    const hash = hashOf(id);
    const rec = hash ? await getRecord<TextureRecord>(TEXTURE_STORE, hash) : undefined;
    if (!rec) continue;
    textures.push({
      hash: rec.hash,
      name: rec.name,
      seamless: rec.seamless,
      image: await blobToDataUrl(rec.source),
    });
  }
  for (const id of sprIds) {
    const hash = hashOf(id);
    const rec = hash ? await getRecord<SpriteRecord>(SPRITE_STORE, hash) : undefined;
    if (!rec) continue;
    spriteSets.push({
      hash: rec.hash,
      name: rec.name,
      autoShadow: rec.autoShadow,
      sprites: await Promise.all(
        rec.sprites.map(async (s) => ({
          image: await blobToDataUrl(s.image),
          radiusFrac: s.radiusFrac,
        })),
      ),
    });
  }
  return { textures, spriteSets };
}

/**
 * Put embedded assets back into IndexedDB.
 *
 * Re-derives the ids from the *bytes*, not from the file's `hash` field, so a
 * hand-edited or truncated project cannot make an image answer to somebody
 * else's id. A mismatch is a warning, not a throw — the rest of the project
 * still imports, and the reference falls back to a built-in.
 */
export async function restoreProjectAssets(assets: ProjectAssets | undefined): Promise<void> {
  if (!assets) return;
  const restore = (async () => {
    for (const tex of assets.textures ?? []) {
      try {
        const blob = dataUrlToBlob(tex.image);
        const hash = await hashBlobs([blob]);
        if (hash !== tex.hash) {
          console.warn(
            `plan-render: embedded texture "${tex.name}" hashes to ${hash}, not ${tex.hash} — stored under the real hash`,
          );
        }
        if (textureIndex.has(hash)) continue;
        const record = await buildTextureRecord(hash, blob, tex.name, tex.seamless ?? 'blend');
        await putRecord(TEXTURE_STORE, record);
        indexTexture(record);
      } catch (err) {
        console.warn('plan-render: could not restore an embedded texture', err);
      }
    }
    for (const set of assets.spriteSets ?? []) {
      try {
        const blobs = (set.sprites ?? []).map((s) => dataUrlToBlob(s.image));
        if (blobs.length === 0) continue;
        const hash = await hashBlobs(blobs);
        if (spriteIndex.has(hash)) continue;
        const record: SpriteRecord = {
          hash,
          name: set.name,
          createdAt: Date.now(),
          autoShadow: set.autoShadow ?? true,
          thumb: '',
          sprites: blobs.map((image, i) => ({
            image,
            radiusFrac: set.sprites[i]?.radiusFrac ?? 0.9,
          })),
        };
        const first = await decodeBlob(blobs[0] as Blob);
        const canvas = canvasOf(first.width, first.height);
        ctx2d(canvas).drawImage(first, 0, 0);
        record.thumb = thumbnailUrl(imageDataOf(canvas));
        first.close();
        await putRecord(SPRITE_STORE, record);
        indexSpriteSet(record);
      } catch (err) {
        console.warn('plan-render: could not restore an embedded sprite set', err);
      }
    }
    emit();
  })();
  pendingRestore = restore.catch(() => undefined);
  await restore;
}

/**
 * A restore started by `parseProject` may still be running when the renderer
 * asks for the texture it just read. Resolution waits on this before deciding
 * that an id is unknown.
 */
let pendingRestore: Promise<void> | null = null;

export function awaitPendingRestore(): Promise<void> {
  return pendingRestore ?? Promise.resolve();
}

/** Test/reset hook: drop the in-memory caches (not the stored records). */
export function clearImportedCaches(): void {
  textureCache.clear();
  spriteBitmapCache.clear();
}

/**
 * Teach `parseProject` how to put embedded art back.
 *
 * `src/core` cannot import `src/assets` (and `parseProject` is synchronous
 * anyway), so the dependency is inverted: this module registers the restore on
 * load, and every entry point that can reach an imported id — the texture
 * generator, the sprite generator, the picker — already imports this module.
 */
setProjectAssetRestorer((assets) => {
  void restoreProjectAssets(assets);
});
