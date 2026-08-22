/**
 * The document's own palette, offered on every colour control.
 *
 * A CAD plan is not styled from a colour wheel — it is restyled *from itself*.
 * The pen colours already in the file are what the eye is matching against, and
 * typing `#6da33e` by hand to pick the green the drawing already uses is the
 * kind of friction that makes a tool feel hostile. So every
 * {@link colorInput} grows a swatch row: the document's distinct fill and
 * stroke colours ranked by how much of the drawing they cover, plus the colours
 * this project has used recently.
 *
 * ## Why this is ambient state
 *
 * `colorInput` is a leaf widget with no store, and it is instantiated from a
 * dozen places (layer fill, layer stroke, every rule card, text, halo, three
 * shadow groups, the page background). Threading a palette through all of them
 * would mean touching every call site for a feature that is the same everywhere.
 * Instead {@link installPaletteSource} subscribes *once* to the store and this
 * module broadcasts; swatch rows register themselves and are pruned when their
 * element leaves the DOM (the inspector rebuilds its tree constantly), so there
 * is nothing to dispose.
 *
 * Recent colours live in `Project.recentColors` rather than in this module, so
 * they travel with an exported preset — and they are written back through
 * `store.setProject(…, { silent: true })`, because picking a colour must not
 * schedule a render on its own account.
 */

import { pushRecentColor } from '../core/project';
import type { PlanDocument, Project } from '../types';
import { el, on } from './dom';
import type { Store } from './store';

/** Most swatches a row will show. Past this the row stops being scannable. */
export const MAX_PALETTE_COLORS = 24;

export interface PaletteColor {
  /** `#rrggbb`. */
  color: string;
  /** Items using it as a fill. */
  fills: number;
  /** Items using it as a stroke. */
  strokes: number;
  /** `fills + strokes` — the rank. */
  count: number;
}

/* ------------------------------------------------------------------ */
/* Census                                                              */
/* ------------------------------------------------------------------ */

const paletteCache = new WeakMap<PlanDocument, PaletteColor[]>();

/**
 * Distinct fill / stroke colours across every layer, most-used first.
 *
 * One pass over all 48k items, cached on the document — the answer cannot
 * change while a document is loaded.
 */
export function documentPalette(doc: PlanDocument): PaletteColor[] {
  const hit = paletteCache.get(doc);
  if (hit) return hit;
  const byColor = new Map<string, PaletteColor>();
  const bump = (raw: string | null, channel: 'fills' | 'strokes'): void => {
    if (!raw) return;
    const color = raw.toLowerCase();
    let entry = byColor.get(color);
    if (!entry) {
      entry = { color, fills: 0, strokes: 0, count: 0 };
      byColor.set(color, entry);
    }
    entry[channel] += 1;
    entry.count += 1;
  };
  for (const item of doc.items) {
    if (item.kind === 'fill' || item.kind === 'fillstroke' || item.kind === 'text') {
      bump(item.fillColor, 'fills');
    }
    if (item.kind === 'stroke' || item.kind === 'fillstroke') {
      bump(item.strokeColor, 'strokes');
    }
  }
  const ranked = [...byColor.values()]
    .sort((a, b) => b.count - a.count || (a.color < b.color ? -1 : 1))
    .slice(0, MAX_PALETTE_COLORS);
  paletteCache.set(doc, ranked);
  return ranked;
}

/** `#6da33e · 1,204 fills · 33 strokes` — the swatch's tooltip. */
export function describeColor(entry: PaletteColor): string {
  const parts: string[] = [];
  if (entry.fills > 0) parts.push(`${entry.fills.toLocaleString()} fill${entry.fills === 1 ? '' : 's'}`);
  if (entry.strokes > 0) {
    parts.push(`${entry.strokes.toLocaleString()} stroke${entry.strokes === 1 ? '' : 's'}`);
  }
  return parts.length ? `${entry.color} · ${parts.join(' · ')}` : entry.color;
}

/* ------------------------------------------------------------------ */
/* Ambient source                                                      */
/* ------------------------------------------------------------------ */

let palette: PaletteColor[] = [];
let recents: string[] = [];
let source: Store | null = null;

type Row = { el: HTMLElement; refresh: () => void };
const rows = new Set<Row>();

function broadcast(): void {
  for (const row of [...rows]) {
    // The inspector throws its control tree away and rebuilds it; a row whose
    // element is no longer in the document is garbage, not a subscriber.
    if (!row.el.isConnected) {
      rows.delete(row);
      continue;
    }
    row.refresh();
  }
}

/**
 * Point the palette at a store. Called once, by the inspector.
 * Returns a disposer; calling it again with another store replaces the source.
 */
export function installPaletteSource(store: Store): () => void {
  source = store;
  const apply = (): void => {
    const state = store.get();
    palette = state.doc ? documentPalette(state.doc) : [];
    recents = state.project?.recentColors ?? [];
  };
  apply();
  broadcast();
  const off = store.subscribe((_state, event) => {
    if (event !== 'document' && event !== 'project') return;
    const before = recents;
    apply();
    if (event === 'document' || before !== recents) broadcast();
  });
  return () => {
    off();
    if (source === store) source = null;
  };
}

export function currentPalette(): readonly PaletteColor[] {
  return palette;
}

export function currentRecents(): readonly string[] {
  return recents;
}

/**
 * Remember a colour the user committed to.
 *
 * Written straight into the project (silently — a recent-colour list is not a
 * visual change and must not cost a render) so it survives a preset export.
 */
export function recordColorUse(color: string): void {
  const next = pushRecentColor(recents, color);
  if (next.length === recents.length && next.every((c, i) => c === recents[i])) return;
  recents = next;
  const store = source;
  const project = store?.project;
  if (store && project) {
    const updated: Project = { ...project, recentColors: next };
    store.setProject(updated, { silent: true });
  }
  broadcast();
}

/* ------------------------------------------------------------------ */
/* Widget                                                              */
/* ------------------------------------------------------------------ */

export interface PaletteRow {
  el: HTMLElement;
  refresh(): void;
}

/**
 * The swatch strip under a colour field: the document's palette, then a
 * divider, then this project's recent picks. Hidden entirely when there is
 * nothing to offer (no document yet).
 */
export function paletteRow(onPick: (color: string) => void): PaletteRow {
  const docStrip = el('div', { class: 'pr-pal-strip' });
  const recentStrip = el('div', { class: 'pr-pal-strip pr-pal-recent' });
  const root = el('div', { class: 'pr-palette' }, docStrip, recentStrip);

  const chip = (color: string, title: string): HTMLElement => {
    const b = el('button', {
      class: 'pr-pal-chip',
      attrs: { type: 'button', title, 'aria-label': title },
      style: { background: color },
    });
    on(b, 'click', (ev) => {
      ev.preventDefault();
      onPick(color);
    });
    return b;
  };

  const refresh = (): void => {
    docStrip.replaceChildren();
    for (const entry of palette) docStrip.appendChild(chip(entry.color, describeColor(entry)));
    recentStrip.replaceChildren();
    for (const color of recents) recentStrip.appendChild(chip(color, `${color} · recent`));
    recentStrip.hidden = recents.length === 0;
    root.hidden = palette.length === 0 && recents.length === 0;
  };

  const row: PaletteRow = { el: root, refresh };
  rows.add(row);
  refresh();
  return row;
}
