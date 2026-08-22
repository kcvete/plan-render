/**
 * Canvas viewport — pan, zoom, and the render request that comes out of it.
 *
 * The panel never draws the plan itself. It owns the canvas, keeps it sized to
 * the device pixel ratio, tracks the view transform, and asks its owner (the
 * integrator, via `onRender`) to paint a {@link RenderRequest}: a page-pt
 * viewport rect plus the dpi that fills the canvas at screen resolution.
 *
 * Requests are coalesced:
 *   - pan / zoom      -> next animation frame, `preview: true`
 *   - style edits     -> throttled to one paint per `renderDebounce` ms while
 *                        the edits keep coming (live slider feedback), plus a
 *                        trailing paint for the final value, `preview: false`
 */

import type { Viewport as PageViewport } from '../types';
import { clamp, el, on } from './dom';
import type { Store } from './store';

/** Everything the renderer needs to paint one frame of the preview. */
export interface RenderRequest {
  canvas: HTMLCanvasElement;
  /** Visible region of the page, in page pt. */
  viewport: PageViewport;
  /** Output px per 72 page pt — `72 * cssScale * devicePixelRatio`. */
  dpi: number;
  /** Canvas backing-store size, device px. */
  width: number;
  height: number;
  /** True while the user is panning/zooming: skip expensive effects. */
  preview: boolean;
}

export interface ViewportOptions {
  /** Called (coalesced) whenever the canvas needs repainting. */
  onRender?: (req: RenderRequest) => void;
  /** ms to wait after a style change before repainting. Default 110. */
  renderDebounce?: number;
}

export interface ViewportPanel {
  el: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  /** Current request, or null when no document is loaded. */
  request(preview: boolean): RenderRequest | null;
  /** Ask for a repaint. `preview` skips heavy effects. */
  invalidate(opts?: { preview?: boolean; immediate?: boolean }): void;
  /** Fit the whole page in the viewport. */
  fit(): void;
  zoomBy(factor: number): void;
  destroy(): void;
}

const MIN_SCALE = 0.01;
const MAX_SCALE = 8;

export function createViewport(store: Store, opts: ViewportOptions = {}): ViewportPanel {
  const debounceMs = opts.renderDebounce ?? 110;

  const canvas = el('canvas', { class: 'pr-canvas' });
  const zoomLabel = el('span', { class: 'pr-zoom-label', text: '100%' });
  const hud = el(
    'div',
    { class: 'pr-hud' },
    button('−', 'Zoom out', () => zoomBy(1 / 1.25)),
    zoomLabel,
    button('+', 'Zoom in', () => zoomBy(1.25)),
    button('Fit', 'Fit page (F)', () => fit()),
  );
  const placeholder = el('div', { class: 'pr-viewport-placeholder' }, 'Drop a PDF to begin');
  const stage = el('div', { class: 'pr-stage' }, canvas, placeholder, hud);
  const root = el('div', { class: 'pr-viewport' }, stage);

  const disposers: (() => void)[] = [];
  let rafId = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingPreview = false;
  /** When the last non-preview paint was handed to `onRender`. */
  let lastPaintAt = -Infinity;
  /**
   * How long the main thread was busy after the last full paint. The render
   * itself runs synchronously once its (cached) assets resolve, so a
   * zero-delay timer queued right after `onRender` fires when it is done.
   * Used to widen the throttle on slow machines: a drag should never spend
   * more than ~1/3 of its time rendering.
   */
  let lastPaintCost = 0;

  /* --- sizing --------------------------------------------------------- */

  /**
   * Device pixels per CSS pixel of the *current* canvas bitmap.
   *
   * Deliberately a stored value rather than `canvas.width / stage.clientWidth`
   * recomputed per frame. `stage.clientWidth` is an integer that flaps by a
   * pixel whenever the panel's scrollbar appears or its content rounds
   * differently, and `resize()` correctly ignores such a flap (the rounded
   * bitmap size is unchanged) — but a live ratio would still shift `dpi` by
   * ~0.1%, which is enough to change `geom.scale` and miss *every* buffered
   * layer's entry in the renderer's per-layer raster cache. Two alternating
   * stage widths then re-rasterised the whole frame on every other render.
   */
  let canvasDpr = Math.min(window.devicePixelRatio || 1, 2);

  function resize(): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(stage.clientWidth * dpr));
    const h = Math.max(1, Math.round(stage.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      canvasDpr = dpr;
      canvas.style.width = `${stage.clientWidth}px`;
      canvas.style.height = `${stage.clientHeight}px`;
      invalidate({ preview: true, immediate: true });
    }
  }

  const ro = new ResizeObserver(() => resize());
  ro.observe(stage);
  disposers.push(() => ro.disconnect());

  /* --- view transform -------------------------------------------------- */

  function fit(): void {
    const doc = store.doc;
    if (!doc) return;
    const pad = 32;
    const w = Math.max(1, stage.clientWidth - pad * 2);
    const h = Math.max(1, stage.clientHeight - pad * 2);
    const scale = Math.min(w / doc.pageSize.width, h / doc.pageSize.height);
    store.setView({
      scale,
      tx: (stage.clientWidth - doc.pageSize.width * scale) / 2,
      ty: (stage.clientHeight - doc.pageSize.height * scale) / 2,
    });
  }

  function zoomBy(factor: number, cx?: number, cy?: number): void {
    const { scale, tx, ty } = store.get().view;
    const next = clamp(scale * factor, MIN_SCALE, MAX_SCALE);
    const px = cx ?? stage.clientWidth / 2;
    const py = cy ?? stage.clientHeight / 2;
    // keep the page point under (px, py) fixed
    const k = next / scale;
    store.setView({ scale: next, tx: px - (px - tx) * k, ty: py - (py - ty) * k });
  }

  disposers.push(
    on(stage, 'wheel', (ev) => {
      if (!store.doc) return;
      ev.preventDefault();
      const rect = stage.getBoundingClientRect();
      const factor = Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0022));
      zoomBy(factor, ev.clientX - rect.left, ev.clientY - rect.top);
    }, { passive: false }),
  );

  disposers.push(
    on(stage, 'pointerdown', (ev) => {
      if (!store.doc || ev.button !== 0) return;
      const start = store.get().view;
      const x0 = ev.clientX;
      const y0 = ev.clientY;
      stage.setPointerCapture(ev.pointerId);
      stage.classList.add('is-panning');
      const move = (m: PointerEvent): void => {
        store.setView({ tx: start.tx + (m.clientX - x0), ty: start.ty + (m.clientY - y0) });
      };
      const up = (): void => {
        stage.classList.remove('is-panning');
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        invalidate({ preview: false });
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    }),
  );

  disposers.push(on(stage, 'dblclick', () => fit()));

  /* --- render scheduling ------------------------------------------------ */

  function request(preview: boolean): RenderRequest | null {
    const doc = store.doc;
    if (!doc || canvas.width === 0) return null;
    const dpr = canvasDpr;
    const { scale, tx, ty } = store.get().view;
    const pxPerPt = scale * dpr;
    if (!(pxPerPt > 0)) return null;
    return {
      canvas,
      viewport: {
        x: -tx / scale,
        y: -ty / scale,
        width: canvas.width / pxPerPt,
        height: canvas.height / pxPerPt,
      },
      dpi: 72 * pxPerPt,
      width: canvas.width,
      height: canvas.height,
      preview,
    };
  }

  function paint(): void {
    const req = request(pendingPreview);
    pendingPreview = false;
    if (!req) return;
    if (!req.preview) {
      lastPaintAt = performance.now();
      // A full paint supersedes any trailing one that was waiting.
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const started = lastPaintAt;
      setTimeout(() => {
        lastPaintCost = performance.now() - started;
      }, 0);
    }
    if (opts.onRender) opts.onRender(req);
    else drawPlaceholder(req);
  }

  /** Minimum gap between full paints while edits keep coming. */
  function throttleMs(): number {
    return Math.max(debounceMs, lastPaintCost * 2);
  }

  function invalidate(o: { preview?: boolean; immediate?: boolean } = {}): void {
    pendingPreview = pendingPreview || o.preview === true;
    if (o.immediate === true || o.preview === true) {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        paint();
      });
      return;
    }
    // Style edit: paint now if the last full paint is old enough, otherwise
    // wait out the remainder (one trailing timer, never reset while waiting —
    // so a continuous drag keeps producing frames instead of starving).
    const elapsed = performance.now() - lastPaintAt;
    const gap = throttleMs();
    if (elapsed >= gap) {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        paint();
      });
      return;
    }
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      paint();
    }, gap - elapsed);
  }

  /** Grid fallback so the viewport is never a blank void before the engine lands. */
  function drawPlaceholder(req: RenderRequest): void {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const doc = store.doc;
    if (!doc) return;
    const s = req.dpi / 72;
    ctx.fillStyle = store.project?.background.color ?? '#ffffff';
    ctx.fillRect(
      -req.viewport.x * s,
      -req.viewport.y * s,
      doc.pageSize.width * s,
      doc.pageSize.height * s,
    );
  }

  /* --- store wiring ------------------------------------------------------ */

  disposers.push(
    store.subscribe((state, event) => {
      if (event === 'document') {
        placeholder.hidden = Boolean(state.doc);
        if (state.doc) fit();
      } else if (event === 'view') {
        zoomLabel.textContent = `${Math.round(state.view.scale * 100)}%`;
        invalidate({ preview: true });
      } else if (event === 'project' || event === 'order') {
        invalidate({ preview: false });
      }
    }),
  );

  placeholder.hidden = Boolean(store.doc);
  queueMicrotask(() => resize());

  return {
    el: root,
    canvas,
    request,
    invalidate,
    fit,
    zoomBy: (factor: number) => zoomBy(factor),
    destroy() {
      for (const d of disposers) d();
      if (rafId) cancelAnimationFrame(rafId);
      if (timer !== null) clearTimeout(timer);
    },
  };
}

function button(label: string, title: string, fn: () => void): HTMLElement {
  const b = el('button', { class: 'pr-hud-btn', text: label, attrs: { type: 'button', title } });
  on(b, 'click', fn);
  return b;
}
