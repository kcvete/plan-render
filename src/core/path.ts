import { PathCmd, type CircleInfo, type PathData, type PathSeg, type Rect } from '../types';

/** Number of line segments a bezier is flattened into for analysis. */
const FLATTEN_STEPS = 8;

/** Build a `Path2D` from flat path data. Works in DOM and worker scopes. */
export function buildPath2D(data: PathData, out?: Path2D): Path2D {
  const p = out ?? new Path2D();
  for (let i = 0, n = data.length; i < n; ) {
    switch (data[i++]) {
      case PathCmd.MoveTo:
        p.moveTo(data[i++], data[i++]);
        break;
      case PathCmd.LineTo:
        p.lineTo(data[i++], data[i++]);
        break;
      case PathCmd.CurveTo:
        p.bezierCurveTo(data[i++], data[i++], data[i++], data[i++], data[i++], data[i++]);
        break;
      case PathCmd.QuadTo:
        p.quadraticCurveTo(data[i++], data[i++], data[i++], data[i++]);
        break;
      case PathCmd.Close:
        p.closePath();
        break;
      default:
        // Corrupt stream — bail rather than loop forever.
        return p;
    }
  }
  return p;
}

/** Replay flat path data onto any canvas-like path sink. */
export function replayPath(data: PathData, ctx: CanvasPath): void {
  for (let i = 0, n = data.length; i < n; ) {
    switch (data[i++]) {
      case PathCmd.MoveTo:
        ctx.moveTo(data[i++], data[i++]);
        break;
      case PathCmd.LineTo:
        ctx.lineTo(data[i++], data[i++]);
        break;
      case PathCmd.CurveTo:
        ctx.bezierCurveTo(data[i++], data[i++], data[i++], data[i++], data[i++], data[i++]);
        break;
      case PathCmd.QuadTo:
        ctx.quadraticCurveTo(data[i++], data[i++], data[i++], data[i++]);
        break;
      case PathCmd.Close:
        ctx.closePath();
        break;
      default:
        return;
    }
  }
}

/** Expand flat path data into the readable segment form (debug / export). */
export function toPathSegments(data: PathData): PathSeg[] {
  const segs: PathSeg[] = [];
  for (let i = 0, n = data.length; i < n; ) {
    switch (data[i++]) {
      case PathCmd.MoveTo:
        segs.push({ op: 'M', x: data[i++], y: data[i++] });
        break;
      case PathCmd.LineTo:
        segs.push({ op: 'L', x: data[i++], y: data[i++] });
        break;
      case PathCmd.CurveTo:
        segs.push({
          op: 'C',
          x1: data[i++],
          y1: data[i++],
          x2: data[i++],
          y2: data[i++],
          x: data[i++],
          y: data[i++],
        });
        break;
      case PathCmd.QuadTo:
        segs.push({ op: 'Q', x1: data[i++], y1: data[i++], x: data[i++], y: data[i++] });
        break;
      case PathCmd.Close:
        segs.push({ op: 'Z' });
        break;
      default:
        return segs;
    }
  }
  return segs;
}

/** Build a `PathData` from readable segments (used by presets / tests). */
export function fromPathSegments(segs: PathSeg[]): PathData {
  const out: number[] = [];
  for (const s of segs) {
    switch (s.op) {
      case 'M':
        out.push(PathCmd.MoveTo, s.x, s.y);
        break;
      case 'L':
        out.push(PathCmd.LineTo, s.x, s.y);
        break;
      case 'C':
        out.push(PathCmd.CurveTo, s.x1, s.y1, s.x2, s.y2, s.x, s.y);
        break;
      case 'Q':
        out.push(PathCmd.QuadTo, s.x1, s.y1, s.x, s.y);
        break;
      case 'Z':
        out.push(PathCmd.Close);
        break;
    }
  }
  return new Float32Array(out);
}

const EMPTY_RECT: Rect = { x: 0, y: 0, w: 0, h: 0 };

/**
 * Control-point-hull bbox. Slightly loose for beziers (never too small), which
 * is exactly what culling and effect padding want.
 */
export function pathBounds(data: PathData): Rect {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let any = false;
  const push = (x: number, y: number): void => {
    any = true;
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  };
  for (let i = 0, n = data.length; i < n; ) {
    switch (data[i++]) {
      case PathCmd.MoveTo:
      case PathCmd.LineTo:
        push(data[i++], data[i++]);
        break;
      case PathCmd.CurveTo:
        push(data[i++], data[i++]);
        push(data[i++], data[i++]);
        push(data[i++], data[i++]);
        break;
      case PathCmd.QuadTo:
        push(data[i++], data[i++]);
        push(data[i++], data[i++]);
        break;
      case PathCmd.Close:
        break;
      default:
        i = n;
        break;
    }
  }
  if (!any) return { ...EMPTY_RECT };
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Count `MoveTo` commands — i.e. the number of subpaths. */
export function countSubpaths(data: PathData): number {
  let count = 0;
  for (let i = 0, n = data.length; i < n; ) {
    const cmd = data[i++];
    if (cmd === PathCmd.MoveTo) count++;
    i += cmdArgCount(cmd);
  }
  return count;
}

export function cmdArgCount(cmd: number): number {
  switch (cmd) {
    case PathCmd.MoveTo:
    case PathCmd.LineTo:
      return 2;
    case PathCmd.CurveTo:
      return 6;
    case PathCmd.QuadTo:
      return 4;
    default:
      return 0;
  }
}

/** Flatten a path into a flat `[x,y,...]` polyline array (all subpaths joined). */
export function flattenPath(data: PathData, steps = FLATTEN_STEPS): Float64Array {
  const pts: number[] = [];
  let cx = 0;
  let cy = 0;
  for (let i = 0, n = data.length; i < n; ) {
    switch (data[i++]) {
      case PathCmd.MoveTo: {
        cx = data[i++];
        cy = data[i++];
        pts.push(cx, cy);
        break;
      }
      case PathCmd.LineTo: {
        cx = data[i++];
        cy = data[i++];
        pts.push(cx, cy);
        break;
      }
      case PathCmd.CurveTo: {
        const x1 = data[i++];
        const y1 = data[i++];
        const x2 = data[i++];
        const y2 = data[i++];
        const x = data[i++];
        const y = data[i++];
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          const mt = 1 - t;
          const a = mt * mt * mt;
          const b = 3 * mt * mt * t;
          const c = 3 * mt * t * t;
          const d = t * t * t;
          pts.push(a * cx + b * x1 + c * x2 + d * x, a * cy + b * y1 + c * y2 + d * y);
        }
        cx = x;
        cy = y;
        break;
      }
      case PathCmd.QuadTo: {
        const x1 = data[i++];
        const y1 = data[i++];
        const x = data[i++];
        const y = data[i++];
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          const mt = 1 - t;
          pts.push(
            mt * mt * cx + 2 * mt * t * x1 + t * t * x,
            mt * mt * cy + 2 * mt * t * y1 + t * t * y,
          );
        }
        cx = x;
        cy = y;
        break;
      }
      case PathCmd.Close:
        break;
      default:
        i = n;
        break;
    }
  }
  return Float64Array.from(pts);
}

export interface CircleDetectOptions {
  /** Minimum outline-fit quality, 0..1. Default 0.9. */
  minCircularity?: number;
  /** Minimum min/max radius ratio of the bbox. Default 0.72. */
  minAspect?: number;
  /** Ignore anything smaller than this (page pt). Default 0.4. */
  minRadius?: number;
  /** Ignore anything larger than this (page pt). Default Infinity. */
  maxRadius?: number;
}

/**
 * Detect near-circular closed outlines — the hook for tree-symbol replacement.
 *
 * CAD circles arrive either as 4 cubic beziers or as a many-sided polygon; both
 * flatten to a ring whose radii about the bbox centre barely vary, which is what
 * this measures. Returns `null` for anything with more than one subpath.
 */
export function detectCircle(data: PathData, opts: CircleDetectOptions = {}): CircleInfo | null {
  const minCircularity = opts.minCircularity ?? 0.9;
  const minAspect = opts.minAspect ?? 0.72;
  const minRadius = opts.minRadius ?? 0.4;
  const maxRadius = opts.maxRadius ?? Infinity;

  if (data.length < 9) return null;
  if (countSubpaths(data) !== 1) return null;

  const b = pathBounds(data);
  const rx = b.w / 2;
  const ry = b.h / 2;
  if (rx <= 0 || ry <= 0) return null;
  const aspect = Math.min(rx, ry) / Math.max(rx, ry);
  if (aspect < minAspect) return null;
  const rMean0 = (rx + ry) / 2;
  if (rMean0 < minRadius || rMean0 > maxRadius) return null;

  const pts = flattenPath(data);
  const count = pts.length >> 1;
  if (count < 6) return null;

  const cx = b.x + rx;
  const cy = b.y + ry;

  // Normalise the ellipse to a unit circle before measuring the fit, so that a
  // deliberately squashed canopy still reads as "circle-like".
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < count; i++) {
    const dx = (pts[i * 2] - cx) / rx;
    const dy = (pts[i * 2 + 1] - cy) / ry;
    const r = Math.hypot(dx, dy);
    sum += r;
    sumSq += r * r;
  }
  const mean = sum / count;
  if (mean <= 1e-6) return null;
  const variance = Math.max(0, sumSq / count - mean * mean);
  const circularity = 1 - Math.sqrt(variance) / mean;
  if (!(circularity >= minCircularity)) return null;

  return { cx, cy, r: (rx + ry) / 2, rx, ry, circularity };
}
