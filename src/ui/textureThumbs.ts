/**
 * Tiny texture swatches for the fill/background dropdowns.
 *
 * These are *UI chips*, not the real thing — `src/assets/textures.ts` owns the
 * actual seamless textures. Drawing our own 48-px approximation keeps the panel
 * independent of the assets module (and instant to open), while still showing
 * the right colour family. If the integrator wants true previews it can call
 * {@link setTextureThumbProvider} with something backed by `generateTexture`.
 */

import { importedLabel, importedThumbUrl, isCustomId } from '../assets/imported';
import type { TextureId } from '../types';
import { clamp } from './dom';

export const TEXTURE_IDS: TextureId[] = [
  'sage',
  'grass',
  'meadow',
  'sand',
  'water',
  'soil',
  'gravel',
  'paper',
  'concrete',
  'canopy',
  'moody-green',
];

export const TEXTURE_LABELS: Record<TextureId, string> = {
  sage: 'Sage ground',
  grass: 'Grass',
  meadow: 'Meadow',
  sand: 'Sand',
  water: 'Water',
  soil: 'Soil',
  gravel: 'Gravel',
  paper: 'Paper',
  concrete: 'Concrete',
  canopy: 'Canopy',
  'moody-green': 'Moody green',
};

interface Recipe {
  base: string;
  blobs: [string, string];
  /** 0..1 monochrome speckle strength. */
  grain: number;
  /** Draw faint directional scratches. */
  scratches?: boolean;
}

const RECIPES: Record<TextureId, Recipe> = {
  sage: { base: '#9aa882', blobs: ['#b8c4a0', '#7f8c66'], grain: 0.1, scratches: true },
  grass: { base: '#7d9455', blobs: ['#93a967', '#61773d'], grain: 0.14 },
  meadow: { base: '#b3c58f', blobs: ['#c9d7a8', '#94a870'], grain: 0.08 },
  sand: { base: '#d9cfae', blobs: ['#e7dfc3', '#c2b48c'], grain: 0.12 },
  water: { base: '#7f95a6', blobs: ['#93a7b6', '#5e7385'], grain: 0.05 },
  soil: { base: '#a08a6d', blobs: ['#b59a79', '#7d6a51'], grain: 0.16, scratches: true },
  gravel: { base: '#b4b0a6', blobs: ['#c8c4ba', '#918d84'], grain: 0.24 },
  paper: { base: '#f2ede1', blobs: ['#faf7ee', '#e2dbcb'], grain: 0.07 },
  concrete: { base: '#c6c4bf', blobs: ['#d6d4cf', '#a9a7a2'], grain: 0.11, scratches: true },
  canopy: { base: '#5c7a3f', blobs: ['#7a9a55', '#41582c'], grain: 0.12 },
  'moody-green': { base: '#3d4a33', blobs: ['#546444', '#25301f'], grain: 0.13 },
};

/** Deterministic 32-bit PRNG so a swatch never changes between renders. */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x1_0000_0000;
  };
}

const cache = new Map<string, string>();
let provider: ((id: TextureId, size: number) => string | null) | null = null;

/** Swap in real previews (e.g. rendered from `src/assets/textures.ts`). */
export function setTextureThumbProvider(
  fn: ((id: TextureId, size: number) => string | null) | null,
): void {
  provider = fn;
  cache.clear();
}

/**
 * A `data:` URL for a small swatch of `id`. Cached per (id, size).
 *
 * Imported textures answer from the store's own stored thumbnail, which is a
 * real downscale of the tile rather than one of the hand-painted
 * approximations below — and, crucially, is available synchronously, because
 * this is called during a layout pass. An import whose metadata has not been
 * hydrated yet falls through to the built-in painter, and the picker repaints
 * when `onImportedAssetsChanged` fires.
 */
export function textureThumbUrl(id: TextureId, size = 48): string {
  if (isCustomId(id)) {
    const thumb = importedThumbUrl(id);
    if (thumb) return thumb;
  }
  const key = `${id}:${size}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const external = provider?.(id, size);
  const url = external ?? paint(id, size);
  cache.set(key, url);
  return url;
}

/** Display name for any texture id, built-in or imported. */
export function textureLabel(id: TextureId): string {
  if (isCustomId(id)) return importedLabel(id);
  return TEXTURE_LABELS[id] ?? id;
}

function paint(id: TextureId, size: number): string {
  const recipe = RECIPES[id] ?? RECIPES.sage;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  ctx.fillStyle = recipe.base;
  ctx.fillRect(0, 0, size, size);

  const rand = rng(hash(id));
  ctx.globalAlpha = 0.55;
  for (let i = 0; i < 14; i++) {
    const r = size * (0.12 + rand() * 0.3);
    const x = rand() * size;
    const y = rand() * size;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    const color = recipe.blobs[i % 2];
    g.addColorStop(0, color);
    g.addColorStop(1, `${color}00`);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  if (recipe.scratches) {
    ctx.strokeStyle = 'rgba(0,0,0,0.10)';
    ctx.lineWidth = 0.6;
    for (let i = 0; i < 8; i++) {
      const x = rand() * size;
      const y = rand() * size;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + (rand() - 0.5) * size * 0.8, y + (rand() - 0.5) * size * 0.5);
      ctx.stroke();
    }
  }

  if (recipe.grain > 0) {
    const img = ctx.getImageData(0, 0, size, size);
    const data = img.data;
    const amp = recipe.grain * 90;
    for (let i = 0; i < data.length; i += 4) {
      const n = (rand() - 0.5) * amp;
      data[i] = clamp(data[i] + n, 0, 255);
      data[i + 1] = clamp(data[i + 1] + n, 0, 255);
      data[i + 2] = clamp(data[i + 2] + n, 0, 255);
    }
    ctx.putImageData(img, 0, 0);
  }

  return canvas.toDataURL('image/png');
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Flat stand-in colour for a texture — used by chips and cheap previews. */
export function textureBaseColor(id: TextureId): string {
  return (RECIPES[id] ?? RECIPES.sage).base;
}

/** Drop the memoised swatches — e.g. after an import is deleted or renamed. */
export function clearTextureThumbCache(): void {
  cache.clear();
}
