/**
 * Keyboard shortcuts + the `?` cheat sheet.
 *
 * One `keydown` listener on `window` and a small overlay, kept out of
 * `panel.ts` so the shortcut table can grow without the app shell growing with
 * it. `createPlanPanel()` installs it with one call and disposes it with the
 * rest of its listeners.
 *
 * Everything here is ignored while focus sits in a form control (`input` /
 * `select` / `textarea` / `contenteditable`) — the inspector is full of them and
 * a stray `h` must type an `h`, not hide a layer. Modifier combinations are left
 * alone too: ⌘Z / ⌃Z and friends belong to the top bar's own handler, which
 * already knows the platform modifier.
 *
 *   [ ]         select the previous / next layer
 *   ⇧[ ⇧]       move the selected layer down / up in paint order
 *   H / ⇧H      toggle visibility · solo (press again to restore)
 *   1 … 9       apply the nth preset, in menu order
 *   Tab         switch the Layer / Page inspector tab, when focus is not
 *               parked on a control (otherwise Tab moves focus, as it must)
 *   A           the text-label tool (again to leave it)
 *   E           export a PNG at the current DPI
 *   0 / F       fit the page
 *   Esc         leave the label tool · deselect · blur the focused control
 *   ?           show or hide the cheat sheet
 */

import { mergeStyle, styleFor } from '../core/project';
import type { Project } from '../types';
import { el, on } from './dom';
import type { Store } from './store';

/** What the shortcut table needs from the panel that the store cannot give it. */
export interface ShortcutPanelApi {
  /** The panel's root element — the cheat sheet is appended here. */
  root: HTMLElement;
  /** Built-in preset ids in menu order — the `1`…`9` targets. */
  readonly presetIds: readonly string[];
  /** Apply a preset by id: the panel's own `applyPresetById`. */
  applyPresetById(presetId: string): Project | null;
  /** Fit the page in the viewport. */
  fit(): void;
  /** Export a PNG — the same callback the top bar's Export button fires. */
  exportPng(dpi: number): void;
}

/**
 * Highest digit a preset can live on. The reachable range is the *shorter* of
 * this and the preset list, so adding a seventh preset needs no edit here — the
 * cheat sheet prints the real range rather than a hard-coded one.
 */
const MAX_PRESET_KEYS = 9;

/** Rows of the cheat sheet: `[keys, what it does]`. */
function cheatsheet(presetKeys: number): readonly (readonly [string, string])[] {
  return [
    ['[  ]', 'Select the previous / next layer'],
    ['⇧[  ⇧]', 'Move the layer down / up in paint order'],
    ['H', 'Toggle the selected layer'],
    ['⇧H', 'Solo the selected layer (again to restore)'],
    [presetKeys > 1 ? `1 – ${presetKeys}` : '1', 'Apply the nth preset'],
    ['Tab', 'Switch the Layer / Page tab (when focus is not on a control)'],
    ['A', 'Text-label tool — click the plan to place one'],
    ['E', 'Export a PNG at the current DPI'],
    ['0  F', 'Fit the page'],
    ['+  −', 'Zoom in / out'],
    ['⌘Z  ⇧⌘Z', 'Undo / redo'],
    ['Esc', 'Leave the tool, deselect, or leave the focused control'],
    ['?', 'Show or hide this list'],
  ];
}

export function installShortcuts(store: Store, panelApi: ShortcutPanelApi): () => void {
  let sheet: HTMLElement | null = null;
  /** Whatever had focus when the sheet opened, so Esc gives it back. */
  let sheetOpener: HTMLElement | null = null;
  /**
   * The visibility map solo hid, so ⇧H can put it back. Scoped to this install
   * rather than to the module, so a fresh panel never resurrects a stale solo.
   */
  let soloSnapshot: Record<string, boolean> | null = null;
  const presetKeys = Math.min(MAX_PRESET_KEYS, panelApi.presetIds.length);

  /* --- cheat sheet ------------------------------------------------------- */

  function buildSheet(): HTMLElement {
    const rows = cheatsheet(presetKeys).map(([keys, what]) =>
      el(
        'div',
        { class: 'pr-shortcuts-row' },
        el('kbd', { class: 'pr-shortcuts-key', text: keys }),
        el('span', { class: 'pr-shortcuts-what', text: what }),
      ),
    );
    const card = el(
      'div',
      { class: 'pr-shortcuts-card' },
      el('div', { class: 'pr-shortcuts-title', text: 'Keyboard shortcuts' }),
      ...rows,
      el('div', { class: 'pr-shortcuts-hint', text: 'Esc or click to close' }),
    );
    const overlay = el(
      'div',
      { class: 'pr-shortcuts', attrs: { role: 'dialog', 'aria-label': 'Keyboard shortcuts' } },
      card,
    );
    // The card is focusable so opening the sheet actually moves focus into
    // it — a role=dialog nobody is looking at announces nothing.
    card.tabIndex = -1;
    on(overlay, 'click', (ev) => {
      // Only the backdrop dismisses. A click anywhere on the card used to
      // close it, which made the text it shows impossible to select.
      if (ev.target === overlay) void hideSheet();
    });
    return overlay;
  }

  function showSheet(): void {
    if (sheet) return;
    sheetOpener = document.activeElement as HTMLElement | null;
    sheet = buildSheet();
    panelApi.root.appendChild(sheet);
    sheet.querySelector<HTMLElement>('.pr-shortcuts-card')?.focus();
  }

  /** `true` when there was a sheet to close. */
  function hideSheet(): boolean {
    if (!sheet) return false;
    sheet.remove();
    sheet = null;
    sheetOpener?.focus?.();
    sheetOpener = null;
    return true;
  }

  /* --- layer helpers ------------------------------------------------------ */

  function visibleOf(project: Project, id: string): boolean {
    return styleFor(project, id).visible;
  }

  /** Write a whole visibility map as ONE undoable step and one repaint. */
  function setVisibility(map: Record<string, boolean>, label: string): void {
    const project = store.project;
    if (!project) return;
    const styles: Project['styles'] = { ...project.styles };
    let changed = false;
    for (const [id, visible] of Object.entries(map)) {
      if (visibleOf(project, id) === visible) continue;
      styles[id] = mergeStyle(styleFor(project, id), { visible });
      changed = true;
    }
    if (!changed) return;
    store.setProject({ ...project, styles }, { label });
  }

  function toggleSolo(): void {
    const project = store.project;
    const ids = store.displayOrder();
    if (!project || ids.length === 0) return;

    if (soloSnapshot) {
      const restore = soloSnapshot;
      soloSnapshot = null;
      setVisibility(Object.fromEntries(ids.map((id) => [id, restore[id] ?? true])), 'unsolo layer');
      return;
    }
    const selected = store.get().selectedLayerId;
    if (!selected || !ids.includes(selected)) return;
    soloSnapshot = Object.fromEntries(ids.map((id) => [id, visibleOf(project, id)]));
    setVisibility(Object.fromEntries(ids.map((id) => [id, id === selected])), 'solo layer');
  }

  /** Step the selection through the layer list, wrapping at both ends. */
  function stepSelection(delta: number): void {
    const ids = store.displayOrder();
    if (ids.length === 0) return;
    const at = ids.indexOf(store.get().selectedLayerId ?? '');
    const next = at < 0 ? (delta > 0 ? 0 : ids.length - 1) : (at + delta + ids.length) % ids.length;
    const id = ids[next];
    if (id) store.select(id);
  }

  /** Move the selected layer through the paint order. `delta` is a list index. */
  function moveSelection(delta: number): void {
    const ids = store.displayOrder();
    const selected = store.get().selectedLayerId;
    if (!selected) return;
    const from = ids.indexOf(selected);
    if (from < 0) return;
    const to = from + delta;
    if (to < 0 || to >= ids.length) return; // reordering does not wrap
    const next = [...ids];
    next.splice(from, 1);
    next.splice(to, 0, selected);
    store.setDisplayOrder(next);
  }

  function applyNthPreset(n: number): void {
    const id = panelApi.presetIds[n];
    if (id) panelApi.applyPresetById(id);
  }

  /**
   * Escape, in the order a user expects it: close the sheet, leave the label
   * tool, drop the label selection, and finally let go of whatever control has
   * focus. That last step matters more than it looks — after a slider drag the
   * range still holds focus, and every shortcut on this table is suppressed
   * while it does, so without it the keyboard appears to stop working.
   */
  function escape(): void {
    if (hideSheet()) return;
    if (store.get().tool !== 'pan') {
      store.setTool('pan');
      return;
    }
    if (store.get().selectedLabelId) {
      store.selectLabel(null);
      return;
    }
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
  }

  /* --- the table ----------------------------------------------------------- */

  function isFormControl(node: EventTarget | null): boolean {
    const target = node as HTMLElement | null;
    if (!target || typeof target.tagName !== 'string') return false;
    if (target.isContentEditable) return true;
    return /^(INPUT|SELECT|TEXTAREA)$/.test(target.tagName);
  }

  const FOCUSABLE =
    'a[href], button, input, select, textarea, [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

  /**
   * Is focus sitting on something the user tabbed to?
   *
   * Tab must only be claimed when the answer is no. `isFormControl` above is
   * not enough on its own: it exempts INPUT/SELECT/TEXTAREA but not BUTTON, and
   * this app has ~70 buttons. Claiming Tab from a focused button made the app a
   * keyboard trap -- focus could never move again, and there was no way out of
   * the app at all.
   */
  function focusIsParked(): boolean {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return false;
    if (active === document.body || active === document.documentElement) return false;
    return active.matches(FOCUSABLE);
  }

  const off = on(window, 'keydown', ((ev: KeyboardEvent) => {
    if (ev.defaultPrevented) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;

    // Escape is the one key that must work *from inside* a control: it is how
    // you get out of one. Everything below it is suppressed there.
    if (ev.key === 'Escape') {
      const active = document.activeElement;
      if (isFormControl(ev.target)) {
        ev.preventDefault();
        if (active instanceof HTMLElement) active.blur();
        return;
      }
      ev.preventDefault();
      escape();
      return;
    }
    if (isFormControl(ev.target)) return;

    const key = ev.key;

    // Brackets: `[` / `]` bare, `{` / `}` on most layouts once Shift is down.
    // `ev.code` is the reliable half, `ev.key` the fallback for odd layouts.
    const bracket =
      ev.code === 'BracketLeft' || key === '[' || key === '{'
        ? -1
        : ev.code === 'BracketRight' || key === ']' || key === '}'
          ? 1
          : 0;
    if (bracket !== 0) {
      ev.preventDefault();
      // The list runs front-to-back, so "up in paint order" is one row up.
      if (ev.shiftKey) moveSelection(bracket > 0 ? -1 : 1);
      else stepSelection(bracket > 0 ? 1 : -1);
      return;
    }

    if (key === 'Tab') {
      // Only when focus is not parked on something tabbable -- otherwise Tab
      // has to keep doing what Tab does everywhere else.
      if (focusIsParked()) return;
      ev.preventDefault();
      store.setTab(store.get().tab === 'layer' ? 'page' : 'layer');
      return;
    }

    // `?` is Shift+/ on a US layout, but not every stack reports the shifted
    // character — accept the physical Slash-with-Shift as well.
    if (key === '?' || (ev.shiftKey && (key === '/' || ev.code === 'Slash'))) {
      ev.preventDefault();
      if (!hideSheet()) showSheet();
      return;
    }

    if (ev.shiftKey) {
      if (key === 'H') {
        ev.preventDefault();
        toggleSolo();
      }
      return;
    }

    if (key === 'h' || key === 'H') {
      const selected = store.get().selectedLayerId;
      if (!selected) return;
      ev.preventDefault();
      store.toggleVisible(selected);
      return;
    }

    if (key === 'a' || key === 'A') {
      ev.preventDefault();
      store.setTool(store.get().tool === 'label' ? 'pan' : 'label');
      return;
    }

    if (key.length === 1 && key >= '1' && key <= String(presetKeys)) {
      ev.preventDefault();
      applyNthPreset(Number(key) - 1);
      return;
    }

    if (key === '0') {
      ev.preventDefault();
      panelApi.fit();
      return;
    }

    if (key === 'e' || key === 'E') {
      ev.preventDefault();
      panelApi.exportPng(store.get().dpi);
    }
  }) as EventListener);

  return () => {
    off();
    hideSheet();
    soloSnapshot = null;
  };
}
