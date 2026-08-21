/**
 * `#rrggbb` helpers. Colours arrive from `src/core` and from `LayerStyle`
 * always as hex strings; the engine needs them as numbers for pixel work and as
 * `rgba()` strings for canvas paint.
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

const HEX3 = /^#?([0-9a-f])([0-9a-f])([0-9a-f])$/i;
const HEX6 = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;

export function parseHex(hex: string, fallback: Rgb = { r: 0, g: 0, b: 0 }): Rgb {
  const short = HEX3.exec(hex);
  if (short) {
    return {
      r: parseInt(short[1] + short[1], 16),
      g: parseInt(short[2] + short[2], 16),
      b: parseInt(short[3] + short[3], 16),
    };
  }
  const long = HEX6.exec(hex);
  if (!long) return fallback;
  return {
    r: parseInt(long[1], 16),
    g: parseInt(long[2], 16),
    b: parseInt(long[3], 16),
  };
}

export function toHex({ r, g, b }: Rgb): string {
  const c = (v: number): string =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

/** `rgba(r, g, b, a)` — used wherever a style opacity has to fold into the colour. */
export function rgba(hex: string, alpha: number): string {
  const { r, g, b } = parseHex(hex);
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return {
    r: a.r + (b.r - a.r) * t,
    g: a.g + (b.g - a.g) * t,
    b: a.b + (b.b - a.b) * t,
  };
}

/** Case/format-insensitive comparison for `symbols.colorFilter` matching. */
export function sameColor(a: string | null, b: string): boolean {
  if (a === null) return false;
  const x = parseHex(a);
  const y = parseHex(b);
  return x.r === y.r && x.g === y.g && x.b === y.b;
}

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
