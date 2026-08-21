/**
 * Deterministic randomness.
 *
 * The renderer must be reproducible: the same `(doc, project, dpi, viewport)`
 * has to produce the same pixels, and a tree must not jump when the user pans.
 * Nothing in `src/engine` may call `Math.random()` — every stochastic value is
 * derived from a style seed mixed with a stable item index.
 */

/** Small, fast, well-distributed 32-bit PRNG. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Mix an arbitrary number of integers into one 32-bit hash (FNV-1a flavoured). */
export function hashInts(...values: number[]): number {
  let h = 0x811c9dc5;
  for (const value of values) {
    let v = value | 0;
    for (let i = 0; i < 4; i++) {
      h ^= v & 0xff;
      h = Math.imul(h, 0x01000193);
      v >>>= 8;
    }
  }
  return h >>> 0;
}

/** A stream seeded by `(seed, index)` — stable per item, independent per layer. */
export function rngFor(seed: number, index: number): () => number {
  return mulberry32(hashInts(seed, index));
}

/** Hash a string into a 32-bit integer, for seeding from layer ids / texture keys. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** `[-1, 1)` from a `[0, 1)` sample. */
export function signed(u: number): number {
  return u * 2 - 1;
}
