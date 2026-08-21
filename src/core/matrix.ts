import type { Matrix } from '../types';

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/**
 * `compose(a, b)` — the matrix that applies `b` first, then `a`.
 * Matches `CanvasRenderingContext2D.transform()` and `pdfjs.Util.transform()`.
 */
export function compose(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

export function applyX(m: Matrix, x: number, y: number): number {
  return m[0] * x + m[2] * y + m[4];
}

export function applyY(m: Matrix, x: number, y: number): number {
  return m[1] * x + m[3] * y + m[5];
}

/** Uniform scale factor of `m` (geometric mean of the singular values). */
export function scaleOf(m: Matrix): number {
  return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 0;
}

/** Largest singular value — the right factor for "how thick does a stroke get". */
export function maxScaleOf(m: Matrix): number {
  const a = m[0];
  const b = m[1];
  const c = m[2];
  const d = m[3];
  const t = a * a + b * b + c * c + d * d;
  const det = a * d - b * c;
  const disc = Math.sqrt(Math.max(0, t * t - 4 * det * det));
  return Math.sqrt(Math.max(0, (t + disc) / 2));
}

export function invert(m: Matrix): Matrix | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) return null;
  return [
    m[3] / det,
    -m[1] / det,
    -m[2] / det,
    m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ];
}
