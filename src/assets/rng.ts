/**
 * Deterministic pseudo-randomness for the procedural asset generators.
 *
 * Everything here is integer-hash based so that the same `(seed, x, y)` triple
 * always yields the same value — no global state, no `Math.random()`. That is
 * what lets `generateTexture()` / `generateTreeSprites()` promise "same seed →
 * same bytes" across sessions, workers and export tiles.
 */

/** 32-bit integer avalanche (a variant of the classic murmur finaliser). */
export function hashInt(x: number): number {
  let h = x | 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h = (h ^ (h >>> 16)) >>> 0;
  return h;
}

/** Hash a 2D lattice coordinate + seed to a uint32. */
export function hash2i(x: number, y: number, seed: number): number {
  let h = (Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ (seed | 0)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2545f491) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0x27d4eb2d) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** Hash a 2D lattice coordinate plus a channel id. */
export function hash3i(x: number, y: number, z: number, seed: number): number {
  return hash2i(x, (Math.imul(y | 0, 0x9e3779b1) ^ Math.imul(z | 0, 0x85ebca6b)) | 0, seed);
}

/** uint32 → float in `[0, 1)`. */
export function toUnit(h: number): number {
  return (h >>> 8) / 0x1000000;
}

/** Hash a 2D lattice coordinate → float in `[0, 1)`. */
export function hash2f(x: number, y: number, seed: number): number {
  return toUnit(hash2i(x, y, seed));
}

/** Classic `mulberry32` stream PRNG — fast, tiny, good enough for art. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Stable string → 32-bit seed (FNV-1a), so ids can seed generators. */
export function seedFromString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Mix several integers into one seed. */
export function mixSeed(...parts: number[]): number {
  let h = 0x9e3779b9;
  for (const p of parts) h = hashInt((h ^ (p | 0)) >>> 0);
  return h >>> 0;
}

/** A tiny convenience wrapper over {@link mulberry32}. */
export class Rng {
  private readonly next01: () => number;

  constructor(seed: number) {
    this.next01 = mulberry32(hashInt(seed) || 1);
  }

  /** Uniform in `[0, 1)`. */
  next(): number {
    return this.next01();
  }

  /** Uniform in `[min, max)`. */
  range(min: number, max: number): number {
    return min + (max - min) * this.next01();
  }

  /** Integer in `[0, n)`. */
  int(n: number): number {
    return Math.min(n - 1, Math.floor(this.next01() * n));
  }

  /** Approximately normal, mean 0, sd ~1 (sum of 3 uniforms — cheap and bounded). */
  gauss(): number {
    return (this.next01() + this.next01() + this.next01() - 1.5) * 1.1547;
  }

  /** Random element of a non-empty array. */
  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)] as T;
  }

  /** `true` with probability `p`. */
  chance(p: number): boolean {
    return this.next01() < p;
  }
}
