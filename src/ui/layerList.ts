/**
 * Left panel — the layer list.
 *
 * Rows are shown front-to-back (top row = painted last), the way every
 * compositing app does it. Drag a row to reorder, click the eye to toggle
 * `style.visible`, click the row to select it for the inspector.
 *
 * Reordering uses pointer events rather than HTML5 drag-and-drop: it works
 * identically under Playwright, gives us a live insertion marker, and never
 * hands the browser a drag image we did not ask for.
 */

import { layerRules, resolveFillOverride, styleFor } from '../core/project';
import type { PlanLayer } from '../types';
import { clear, el, icon, on } from './dom';
import type { Store } from './store';

export interface LayerList {
  el: HTMLElement;
  /** Rebuild rows from scratch (document or order changed). */
  rebuild(): void;
  /** Cheap refresh of eye / selection state. */
  sync(): void;
  destroy(): void;
}

interface RowRefs {
  el: HTMLElement;
  layerId: string;
  eye: HTMLButtonElement;
  badges: HTMLElement;
}

export function createLayerList(store: Store): LayerList {
  const list = el('div', { class: 'pr-layers' });
  const empty = el('p', { class: 'pr-empty', text: 'No document loaded.' });
  const root = el(
    'div',
    { class: 'pr-panel pr-panel-left' },
    el(
      'header',
      { class: 'pr-panel-head' },
      el('h2', { text: 'Layers' }),
      el('span', { class: 'pr-hint', text: 'top = front' }),
    ),
    el('div', { class: 'pr-panel-body' }, list, empty),
  );

  let rows: RowRefs[] = [];
  const disposers: (() => void)[] = [];

  /* --- drag state ---------------------------------------------------- */
  let dragId: string | null = null;
  let dragRow: HTMLElement | null = null;
  let dropIndex = -1;
  const marker = el('div', { class: 'pr-drop-marker' });

  function rebuild(): void {
    const doc = store.doc;
    clear(list);
    rows = [];
    empty.hidden = Boolean(doc);
    if (!doc) return;

    for (const layerId of store.displayOrder()) {
      const layer = doc.layerById.get(layerId);
      if (layer) list.appendChild(buildRow(layer));
    }
    sync();
  }

  function buildRow(layer: PlanLayer): HTMLElement {
    const grip = el('span', { class: 'pr-grip' }, icon('grip', 14));
    const eye = el('button', {
      class: 'pr-eye',
      attrs: { type: 'button', title: 'Toggle visibility', 'aria-label': 'Toggle visibility' },
    });
    const badges = el('span', { class: 'pr-layer-badges' });
    const rowEl = el(
      'div',
      { class: 'pr-layer', dataset: { layerId: layer.id }, attrs: { tabindex: '0' } },
      grip,
      eye,
      el(
        'span',
        { class: 'pr-layer-main' },
        el('span', { class: 'pr-layer-name', text: layer.name, title: layer.name }),
        badges,
      ),
      el('span', { class: 'pr-layer-count', text: formatCount(layer.itemCount) }),
    );

    on(eye, 'click', (ev) => {
      ev.stopPropagation();
      store.toggleVisible(layer.id);
    });
    on(rowEl, 'click', () => store.select(layer.id));
    on(rowEl, 'keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        store.select(layer.id);
      }
    });
    on(rowEl, 'pointerdown', (ev) => startDrag(ev, rowEl, layer.id));

    rows.push({ el: rowEl, layerId: layer.id, eye, badges });
    return rowEl;
  }

  /* --- reordering ----------------------------------------------------- */

  function startDrag(ev: PointerEvent, rowEl: HTMLElement, layerId: string): void {
    if (ev.button !== 0) return;
    const target = ev.target as HTMLElement;
    if (target.closest('.pr-eye')) return;

    const startY = ev.clientY;
    let active = false;

    const move = (m: PointerEvent): void => {
      if (!active) {
        if (Math.abs(m.clientY - startY) < 4) return;
        active = true;
        dragId = layerId;
        dragRow = rowEl;
        rowEl.classList.add('is-dragging');
        list.classList.add('is-reordering');
        rowEl.setPointerCapture(ev.pointerId);
      }
      updateDropTarget(m.clientY);
    };
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (!active) return;
      commitDrop();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  function updateDropTarget(clientY: number): void {
    const boxes = rows.map((r) => ({ id: r.layerId, rect: r.el.getBoundingClientRect() }));
    dropIndex = boxes.length;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (clientY < b.rect.top + b.rect.height / 2) {
        dropIndex = i;
        break;
      }
    }
    const at = boxes[dropIndex];
    if (at) list.insertBefore(marker, rows[dropIndex].el);
    else list.appendChild(marker);
  }

  function commitDrop(): void {
    const id = dragId;
    dragRow?.classList.remove('is-dragging');
    list.classList.remove('is-reordering');
    marker.remove();
    dragId = null;
    dragRow = null;
    if (!id || dropIndex < 0) return;

    const ids = rows.map((r) => r.layerId);
    const from = ids.indexOf(id);
    if (from < 0) return;
    let to = dropIndex;
    if (to > from) to -= 1;
    if (to === from) return;
    ids.splice(from, 1);
    ids.splice(to, 0, id);
    store.setDisplayOrder(ids); // emits 'order' -> rebuild()
  }

  /* --- state sync ------------------------------------------------------ */

  function sync(): void {
    const { project, selectedLayerId } = store.get();
    for (const row of rows) {
      const style = project ? styleFor(project, row.layerId) : null;
      const visible = style?.visible ?? true;
      row.el.classList.toggle('is-selected', row.layerId === selectedLayerId);
      row.el.classList.toggle('is-hidden', !visible);
      clear(row.eye);
      row.eye.appendChild(icon(visible ? 'eye' : 'eyeOff', 14));

      clear(row.badges);
      if (!style) continue;
      if (style.symbols.mode === 'trees') row.badges.appendChild(dot('trees', '#7fb069'));
      if (style.fill.mode === 'texture') row.badges.appendChild(dot('texture', '#c9a86a'));
      const rules = layerRules(style);
      if (rules.length > 0) {
        row.badges.appendChild(dot(`${rules.length} colour rules`, '#c07fb0'));
      }
      if (resolveFillOverride(style) !== 'source') {
        row.badges.appendChild(dot('fill override', '#d2705c'));
      }
      if (style.effects.dropShadow.enabled || style.effects.innerShadow.enabled) {
        row.badges.appendChild(dot('shadow', '#6f8fb0'));
      }
      if (style.opacity < 1) {
        row.badges.appendChild(
          el('span', { class: 'pr-layer-op', text: `${Math.round(style.opacity * 100)}%` }),
        );
      }
    }
  }

  /** True when the DOM no longer matches the project's paint order. */
  function orderChanged(): boolean {
    const want = store.displayOrder();
    if (want.length !== rows.length) return true;
    return want.some((id, i) => rows[i].layerId !== id);
  }

  const off = store.subscribe((_state, event) => {
    if (event === 'document' || event === 'order') rebuild();
    else if (event === 'project') {
      // A wholesale project swap (preset applied, JSON imported) can reorder.
      if (orderChanged()) rebuild();
      else sync();
    } else if (event === 'selection') sync();
  });
  disposers.push(off);

  rebuild();

  return {
    el: root,
    rebuild,
    sync,
    destroy() {
      for (const d of disposers) d();
    },
  };
}

function dot(title: string, color: string): HTMLElement {
  return el('span', { class: 'pr-dot', title, style: { background: color } });
}

/**
 * Item count for the layer list: `938`, `1.2k`, `44k`.
 *
 * The two branches used to compute the same expression, so the sample plan's
 * 43,642-item layer read `43.6k` — a decimal nobody needs at that magnitude,
 * in a column that is otherwise `tabular-nums` narrow.
 */
function formatCount(n: number): string {
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}
