/**
 * Text-label model — defaults, ids, sanitising and geometry.
 *
 * A label is a piece of *sheet* chrome, not a CAD layer: it belongs to
 * {@link AnnotationSettings} alongside the north arrow, the scale bar and the
 * legend, which is what puts it into the PNG, the layered PDF and the DXF
 * without any of those three growing a special case (see
 * `src/engine/annotations.ts`).
 *
 * Kept out of `src/core/project.ts` so the feature owns its own file; that
 * module only calls {@link defaultLabels} (a fresh project has none) and
 * {@link normalizeLabels} (an imported preset).
 *
 * Nothing here draws and nothing here touches the DOM. {@link labelBox} is the
 * one piece of geometry the painter and the canvas hit test *must* agree on, so
 * it lives here and both sides import it — what you can click is exactly what
 * you can see. It measures with the same `EM_WIDTH` estimate the legend uses
 * (`src/engine/annotations.ts`), because the label IR is consumed by three
 * back-ends and only one of them can measure a string.
 */

import type { TextLabel } from '../types';

/** Font-size floor/ceiling the inspector's slider and the parser agree on. */
export const MIN_LABEL_FONT_PT = 4;
export const MAX_LABEL_FONT_PT = 96;
/** Halo (paper-coloured glyph outline) thickness ceiling, page pt. */
export const MAX_LABEL_HALO_PT = 8;
/** Where a freshly-added leader target lands, relative to the label, page pt. */
export const LEADER_OFFSET_PT = 60;

const ALIGNS = ['left', 'center', 'right'] as const;
const LEADER_STYLES = ['line', 'arrow', 'dot'] as const;

/** A new project has no labels. */
export function defaultLabels(): TextLabel[] {
  return [];
}

let idCounter = 0;

/**
 * A fresh id, unique within a session without a uuid dependency: a monotonic
 * counter plus the clock, so two labels added in the same millisecond differ.
 */
export function newLabelId(): string {
  idCounter += 1;
  return `t${Date.now().toString(36)}${idCounter.toString(36)}`;
}

/**
 * A label with sane defaults at a page point. `patch` overrides anything the
 * caller cares about (the viewport passes nothing but the position).
 *
 * `fontSize` scales with the sheet: 14 pt is invisible on a 3370 pt plan and
 * enormous on an A4 detail, so the default is a fraction of the short edge with
 * the usual 14 pt as its floor.
 */
export function createLabel(
  x: number,
  y: number,
  patch: Partial<TextLabel> = {},
  pageShortEdgePt = 0,
): TextLabel {
  const fontSize = clampNumber(
    pageShortEdgePt > 0 ? pageShortEdgePt * 0.012 : 14,
    MIN_LABEL_FONT_PT,
    MAX_LABEL_FONT_PT,
    14,
  );
  return {
    id: newLabelId(),
    text: 'Label',
    x,
    y,
    fontSize,
    color: '#2f3630',
    bold: false,
    align: 'left',
    halo: Math.max(0.5, fontSize * 0.12),
    leader: null,
    leaderStyle: 'arrow',
    opacity: 1,
    ...patch,
  };
}

/**
 * Coerce whatever a preset file carries into a well-formed `TextLabel[]`.
 *
 * Same posture as the rest of `normalizeAnnotations`: a malformed entry is
 * dropped or clamped rather than thrown on, so one bad label cannot kill an
 * import. Ids are de-duplicated because they key the UI selection.
 */
export function normalizeLabels(raw: unknown): TextLabel[] {
  if (!Array.isArray(raw)) return [];
  const out: TextLabel[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const a = entry as Partial<TextLabel>;
    if (!Number.isFinite(a.x) || !Number.isFinite(a.y)) continue;
    let id = typeof a.id === 'string' && a.id ? a.id : newLabelId();
    while (seen.has(id)) id = newLabelId();
    seen.add(id);
    const leader = a.leader;
    out.push({
      id,
      text: typeof a.text === 'string' ? a.text : '',
      x: a.x as number,
      y: a.y as number,
      fontSize: clampNumber(a.fontSize, MIN_LABEL_FONT_PT, MAX_LABEL_FONT_PT, 14),
      color: typeof a.color === 'string' ? a.color : '#2f3630',
      bold: a.bold === true,
      align: pick(ALIGNS, a.align, 'left'),
      halo: clampNumber(a.halo, 0, MAX_LABEL_HALO_PT, 0),
      leader:
        leader && Number.isFinite(leader.x) && Number.isFinite(leader.y)
          ? { x: leader.x, y: leader.y }
          : null,
      leaderStyle: pick(LEADER_STYLES, a.leaderStyle, 'arrow'),
      opacity: clampNumber(a.opacity, 0, 1, 1),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Geometry — shared by the painter, the exporters and the hit test    */
/* ------------------------------------------------------------------ */

/**
 * Average glyph width as a fraction of the em.
 *
 * The same 0.58 the legend truncates with, and for the same reason: the label
 * IR goes out through canvas, pdf-lib and DXF, and a box measured on one of
 * them would put the leader's start point somewhere else on the other two.
 */
const EM_WIDTH = 0.58;
/** Line box height as a multiple of the font size. */
const LINE_HEIGHT = 1.2;
/** Breathing room around the glyphs, as a multiple of the font size. */
const PAD_RATIO = 0.28;

/** A label's text as one line: newlines would not measure or draw predictably. */
export function labelText(a: Pick<TextLabel, 'text'>): string {
  return a.text.replace(/\s*\n\s*/g, ' ');
}

/** Estimated advance width of a label's text, page pt. */
export function labelWidth(a: Pick<TextLabel, 'text' | 'fontSize' | 'bold'>): number {
  const size = Math.max(0.5, a.fontSize);
  // Bold is ~4 % wider in every humanist sans; close enough for a hit box.
  return labelText(a).length * size * EM_WIDTH * (a.bold ? 1.04 : 1);
}

/** Padded box of a label in page pt — its hit area and the leader's origin. */
export interface LabelBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** Centre, i.e. where a leader line aims from. */
  cx: number;
  cy: number;
}

export function labelBox(a: TextLabel): LabelBox {
  const size = Math.max(0.5, a.fontSize);
  const width = labelWidth(a);
  const pad = size * PAD_RATIO + Math.max(0, a.halo);
  const height = size * LINE_HEIGHT;
  const left = a.align === 'center' ? a.x - width / 2 : a.align === 'right' ? a.x - width : a.x;
  const top = a.y - height / 2;
  return {
    left: left - pad,
    top: top - pad,
    right: left + width + pad,
    bottom: top + height + pad,
    cx: left + width / 2,
    cy: a.y,
  };
}

/**
 * Where the segment from the box's centre to `(tx, ty)` leaves the box — the
 * point a leader should start from, so the line never overlaps its own label.
 * `null` when the target is inside the box.
 */
export function labelBoxExit(
  box: LabelBox,
  tx: number,
  ty: number,
): { x: number; y: number } | null {
  if (tx >= box.left && tx <= box.right && ty >= box.top && ty <= box.bottom) return null;
  const dx = tx - box.cx;
  const dy = ty - box.cy;
  const hw = (box.right - box.left) / 2;
  const hh = (box.bottom - box.top) / 2;
  // Largest t still on the rectangle: the smaller of the two axis-wise exits.
  const tX = dx === 0 ? Infinity : hw / Math.abs(dx);
  const tY = dy === 0 ? Infinity : hh / Math.abs(dy);
  const t = Math.min(tX, tY);
  if (!Number.isFinite(t)) return null;
  return { x: box.cx + dx * t, y: box.cy + dy * t };
}

/* ------------------------------------------------------------------ */

function clampNumber(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return Math.min(max, Math.max(min, n));
}

function pick<T extends string>(valid: readonly T[], v: unknown, fallback: T): T {
  return valid.includes(v as T) ? (v as T) : fallback;
}
