/**
 * Canvas plumbing shared by the whole engine.
 *
 * Everything internal draws into an {@link AnyCanvas} — an `OffscreenCanvas`
 * when the environment has one (cheaper: no DOM node, no style/layout), and a
 * detached `<canvas>` otherwise. `Ctx2D` is deliberately a single concrete type
 * rather than a union, because a union of the two 2D context interfaces makes
 * every overloaded call (`drawImage`, `createPattern`, …) unresolvable for TS.
 */

export type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

/**
 * The 2D context type used everywhere internally.
 * `OffscreenCanvasRenderingContext2D` is structurally compatible for everything
 * we call, so {@link get2d} narrows to this one type.
 */
export type Ctx2D = CanvasRenderingContext2D;

const HAS_OFFSCREEN = typeof OffscreenCanvas !== 'undefined';

/** Hard ceiling for a single canvas dimension (Chrome refuses past 16384). */
const CANVAS_DIM_LIMIT = 16384;
/** Chrome caps total canvas *area* around 2^28 px; stay under it. */
const CANVAS_AREA_LIMIT = 268_000_000;

export function createCanvas(width: number, height: number): AnyCanvas {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (HAS_OFFSCREEN) return new OffscreenCanvas(w, h);
  const el = document.createElement('canvas');
  el.width = w;
  el.height = h;
  return el;
}

export function canvasFits(width: number, height: number): boolean {
  return (
    width <= CANVAS_DIM_LIMIT && height <= CANVAS_DIM_LIMIT && width * height <= CANVAS_AREA_LIMIT
  );
}

function clearCanvas(canvas: AnyCanvas): void {
  const ctx = get2d(canvas);
  resetCtx(ctx);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
}

/** Resize in place. Always leaves the canvas cleared. */
export function resizeCanvas(canvas: AnyCanvas, width: number, height: number): void {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (canvas.width === w && canvas.height === h) {
    clearCanvas(canvas);
    return;
  }
  canvas.width = w;
  canvas.height = h;
}

export interface Ctx2DOptions {
  willReadFrequently?: boolean;
  alpha?: boolean;
}

export function get2d(canvas: AnyCanvas, options?: Ctx2DOptions): Ctx2D {
  const ctx = canvas.getContext('2d', options);
  if (!ctx) throw new Error('plan-render: 2D canvas context unavailable');
  return ctx as unknown as Ctx2D;
}

/** Reset a context to a known state (transform, alpha, blend, filter, dash…). */
export function resetCtx(ctx: Ctx2D): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.filter = 'none';
  ctx.setLineDash([]);
  ctx.lineDashOffset = 0;
  ctx.shadowBlur = 0;
  ctx.shadowColor = 'rgba(0,0,0,0)';
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
}

let ctxFilterSupport: boolean | null = null;

/** Feature-detect `ctx.filter` (Safari < 16.4 and some workers lack it). */
export function supportsCtxFilter(): boolean {
  if (ctxFilterSupport !== null) return ctxFilterSupport;
  try {
    const ctx = get2d(createCanvas(1, 1));
    ctx.filter = 'blur(1px)';
    ctxFilterSupport = ctx.filter !== 'none' && ctx.filter !== '';
  } catch {
    ctxFilterSupport = false;
  }
  return ctxFilterSupport;
}

export async function canvasToBlob(
  canvas: AnyCanvas,
  type = 'image/png',
  quality?: number,
): Promise<Blob> {
  if ('convertToBlob' in canvas) {
    return canvas.convertToBlob({ type, quality });
  }
  const el = canvas;
  return await new Promise<Blob>((resolve, reject) => {
    el.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('toBlob() returned null'))),
      type,
      quality,
    );
  });
}

/**
 * Reusable scratch canvases. Layer buffers, masks and blur scratch all come
 * from here: at export sizes a fresh 8192² canvas per layer per tile would
 * thrash hundreds of megabytes.
 */
export class CanvasPool {
  private readonly free: AnyCanvas[] = [];
  private readonly busy = new Set<AnyCanvas>();

  acquire(width: number, height: number): AnyCanvas {
    const canvas = this.free.pop() ?? createCanvas(width, height);
    resizeCanvas(canvas, width, height);
    this.busy.add(canvas);
    return canvas;
  }

  release(canvas: AnyCanvas): void {
    if (!this.busy.delete(canvas)) return;
    this.free.push(canvas);
  }

  dispose(): void {
    for (const c of this.free) resizeCanvas(c, 1, 1);
    for (const c of this.busy) resizeCanvas(c, 1, 1);
    this.free.length = 0;
    this.busy.clear();
  }
}

/** Give the event loop a turn — used between export tiles. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * The one abort throw for the whole app -- renders and both exporters. The
 * message is deliberately neutral: callers key on `err.name === 'AbortError'`,
 * and a DXF export reporting "render aborted" was just confusing.
 */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
}
