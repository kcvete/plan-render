/**
 * Reusable form controls.
 *
 * Every factory returns `{ el, set }`. `set()` writes a value into the widget
 * **without** firing its change callback, which is what lets the inspector stay
 * in sync with an externally-replaced `Project` (preset applied, JSON imported)
 * while you are dragging a slider in it.
 *
 * Callbacks receive `(value, continuous)`. `continuous === true` means "the user
 * is still dragging" — the store coalesces those into one render.
 */

import type { BlendMode, TextureId } from '../types';
import { clamp, el, icon, normalizeHex, on } from './dom';
import { paletteRow, recordColorUse } from './palette';
import { TEXTURE_IDS, TEXTURE_LABELS, textureThumbUrl } from './textureThumbs';

export interface Control<T> {
  el: HTMLElement;
  set(value: T): void;
}

type Change<T> = (value: T, continuous: boolean) => void;

/* ------------------------------------------------------------------ */
/* Layout                                                              */
/* ------------------------------------------------------------------ */

/**
 * Every focusable thing a control factory can put in a row.
 *
 * `[tabindex]` is deliberately absent: nothing in this file makes a focusable
 * non-form element, and matching it would drag in unrelated widgets.
 */
const FOCUSABLE = 'input, select, textarea, button';
/** Source of unique ids for the `label[for]` links {@link row} mints. */
let controlIdSeq = 0;

/**
 * Give a row's controls the row label as their accessible name.
 *
 * `row()` renders the label as a *sibling* of the control, so without this a
 * screen reader reads the whole inspector as an undifferentiated list of
 * "slider" and "edit text" — 137 controls with no name between them. The first
 * focusable field gets `label[for]`; the rest — a slider's numeric readout, a
 * colour picker's hex field — get an `aria-label` derived from the same
 * string, since a `<label>` can only point at one control. Fields already
 * inside a `<label>` (what `checkbox()` builds) or already named are skipped.
 */
function nameRowControls(labelEl: HTMLElement, text: string, control: HTMLElement): void {
  const found: HTMLElement[] = [];
  if (control.matches(FOCUSABLE)) found.push(control);
  found.push(...control.querySelectorAll<HTMLElement>(FOCUSABLE));
  const unnamed = found.filter(
    (c) => !c.closest('label') && !c.getAttribute('aria-label') && !c.id,
  );
  const first = unnamed.shift();
  if (!first) return;
  first.id = `pr-c${++controlIdSeq}`;
  (labelEl as HTMLLabelElement).htmlFor = first.id;
  for (const c of unnamed) {
    // Buttons carry their own name (icon title, text content), and calling a
    // palette chip "Fill colour" would be a lie. Only silent fields need one.
    if (c.tagName === 'BUTTON') continue;
    const suffix = c.classList.contains('pr-hex') ? 'hex' : 'value';
    c.setAttribute('aria-label', `${text} ${suffix}`);
  }
}

/** A labelled row: `label` on the left, control on the right. */
export function row(label: string, control: HTMLElement, hint?: string): HTMLElement {
  const labelEl = el('label', { class: 'pr-row-label', text: label });
  nameRowControls(labelEl, label, control);
  return el(
    'div',
    { class: 'pr-row', title: hint },
    labelEl,
    el('div', { class: 'pr-row-control' }, control),
  );
}

/** A full-width row (control spans both columns). */
export function wideRow(control: HTMLElement): HTMLElement {
  return el('div', { class: 'pr-row pr-row-wide' }, control);
}

export interface Section {
  el: HTMLElement;
  body: HTMLElement;
  setOpen(open: boolean): void;
  setBadge(text: string | null): void;
}

/** Collapsible titled section. */
export function section(title: string, opts: { open?: boolean } = {}): Section {
  const body = el('div', { class: 'pr-section-body' });
  const badge = el('span', { class: 'pr-badge' });
  badge.hidden = true;
  const chevron = icon('chevron', 12);
  chevron.classList.add('pr-chevron');
  const head = el(
    'button',
    { class: 'pr-section-head', attrs: { type: 'button' } },
    chevron,
    el('span', { class: 'pr-section-title', text: title }),
    badge,
  );
  const wrap = el('section', { class: 'pr-section' }, head, body);
  const setOpen = (open: boolean): void => {
    wrap.classList.toggle('is-open', open);
    head.setAttribute('aria-expanded', String(open));
  };
  on(head, 'click', () => setOpen(!wrap.classList.contains('is-open')));
  setOpen(opts.open ?? true);
  return {
    el: wrap,
    body,
    setOpen,
    setBadge(text) {
      badge.textContent = text ?? '';
      badge.hidden = text === null;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Primitives                                                          */
/* ------------------------------------------------------------------ */

export interface SliderOptions {
  min: number;
  max: number;
  step?: number;
  value: number;
  /** Number of decimals in the readout. Default derived from `step`. */
  decimals?: number;
  suffix?: string;
  onChange: Change<number>;
}

/** Range slider + editable numeric readout. */
export function slider(opts: SliderOptions): Control<number> {
  const step = opts.step ?? 0.01;
  const decimals = opts.decimals ?? (step >= 1 ? 0 : step >= 0.1 ? 1 : 2);
  const range = el('input', {
    class: 'pr-range',
    attrs: { type: 'range', min: opts.min, max: opts.max, step, value: opts.value },
  });
  const num = el('input', {
    class: 'pr-num',
    attrs: { type: 'text', inputmode: 'decimal', value: opts.value.toFixed(decimals) },
  });
  const suffix = opts.suffix
    ? el('span', { class: 'pr-suffix', text: opts.suffix })
    : null;

  let value = opts.value;
  const write = (v: number): void => {
    value = v;
    range.value = String(v);
    num.value = v.toFixed(decimals);
  };

  on(range, 'input', () => {
    write(Number(range.value));
    opts.onChange(value, true);
  });
  on(range, 'change', () => {
    write(Number(range.value));
    opts.onChange(value, false);
  });
  const commitNum = (): void => {
    const parsed = Number(num.value.replace(',', '.'));
    write(Number.isFinite(parsed) ? clamp(parsed, opts.min, opts.max) : value);
    opts.onChange(value, false);
  };
  on(num, 'change', commitNum);
  on(num, 'keydown', (ev) => {
    if (ev.key === 'Enter') {
      commitNum();
      num.blur();
    }
  });

  return {
    el: el('div', { class: 'pr-slider' }, range, num, suffix),
    set(v) {
      if (document.activeElement === num) return;
      write(v);
    },
  };
}

export interface ColorInputOptions {
  /**
   * Drop the document-palette swatch row. Only for a control where the row
   * would not fit; the whole point is that *every* colour control has one.
   */
  palette?: boolean;
}

/**
 * Colour swatch + hex field, over a strip of the document's own palette and the
 * project's recent picks (see `src/ui/palette.ts`). Clicking a swatch commits it
 * exactly as typing the hex would.
 */
export function colorInput(
  value: string,
  onChange: Change<string>,
  opts: ColorInputOptions = {},
): Control<string> {
  const picker = el('input', {
    class: 'pr-color',
    attrs: { type: 'color', value: normalizeHex(value) },
  });
  const hex = el('input', {
    class: 'pr-hex',
    attrs: { type: 'text', spellcheck: 'false', value: normalizeHex(value) },
  });

  on(picker, 'input', () => {
    hex.value = picker.value;
    onChange(picker.value, true);
  });
  on(picker, 'change', () => {
    hex.value = picker.value;
    recordColorUse(picker.value);
    onChange(picker.value, false);
  });
  const commit = (): void => {
    const v = normalizeHex(hex.value, picker.value);
    hex.value = v;
    picker.value = v;
    recordColorUse(v);
    onChange(v, false);
  };
  on(hex, 'change', commit);
  on(hex, 'keydown', (ev) => {
    if (ev.key === 'Enter') commit();
  });

  const swatches =
    opts.palette === false
      ? null
      : paletteRow((color) => {
          const v = normalizeHex(color, picker.value);
          picker.value = v;
          hex.value = v;
          recordColorUse(v);
          onChange(v, false);
        });

  return {
    el: el(
      'div',
      { class: 'pr-colorfield' },
      el('div', { class: 'pr-colorwrap' }, picker, hex),
      swatches?.el,
    ),
    set(v) {
      const norm = normalizeHex(v);
      picker.value = norm;
      if (document.activeElement !== hex) hex.value = norm;
    },
  };
}

export function select<T extends string>(
  options: readonly (readonly [T, string])[],
  value: T,
  onChange: Change<T>,
): Control<T> {
  const sel = el('select', { class: 'pr-select' });
  for (const [v, label] of options) {
    sel.appendChild(el('option', { text: label, attrs: { value: v } }));
  }
  sel.value = value;
  on(sel, 'change', () => onChange(sel.value as T, false));
  return {
    el: sel,
    set(v) {
      sel.value = v;
    },
  };
}

export function checkbox(
  label: string,
  value: boolean,
  onChange: Change<boolean>,
): Control<boolean> {
  const box = el('input', { class: 'pr-check', attrs: { type: 'checkbox' } });
  box.checked = value;
  on(box, 'change', () => onChange(box.checked, false));
  const wrap = el('label', { class: 'pr-checkwrap' }, box, el('span', { text: label }));
  return {
    el: wrap,
    set(v) {
      box.checked = v;
    },
  };
}

/**
 * Integer seed field with a shuffle button. A slider is wrong here — a seed is
 * nominal, not ordinal, and presets ship large values (e.g. `20240521`).
 */
export function seedInput(value: number, onChange: Change<number>): Control<number> {
  const field = el('input', {
    class: 'pr-num pr-seed',
    attrs: { type: 'text', inputmode: 'numeric', value: String(Math.round(value)) },
  });
  const shuffle = el('button', {
    class: 'pr-mini-btn',
    text: '⟳',
    attrs: { type: 'button', title: 'Randomise seed' },
  });
  const commit = (n: number): void => {
    field.value = String(n);
    onChange(n, false);
  };
  on(field, 'change', () => {
    const parsed = Math.round(Number(field.value));
    commit(Number.isFinite(parsed) ? Math.abs(parsed) : 1);
  });
  on(shuffle, 'click', () => commit(Math.floor(Math.random() * 1_000_000) + 1));
  return {
    el: el('div', { class: 'pr-seedwrap' }, field, shuffle),
    set(v) {
      if (document.activeElement === field) return;
      field.value = String(Math.round(v));
    },
  };
}

/** Pill-style segmented control. */
export function segmented<T extends string>(
  options: readonly (readonly [T, string])[],
  value: T,
  onChange: Change<T>,
): Control<T> {
  const buttons = new Map<T, HTMLButtonElement>();
  const wrap = el('div', { class: 'pr-seg' });
  for (const [v, label] of options) {
    const b = el('button', { class: 'pr-seg-btn', text: label, attrs: { type: 'button' } });
    on(b, 'click', () => {
      set(v);
      onChange(v, false);
    });
    buttons.set(v, b);
    wrap.appendChild(b);
  }
  function set(v: T): void {
    for (const [key, b] of buttons) b.classList.toggle('is-active', key === v);
  }
  set(value);
  return { el: wrap, set };
}

const BLEND_MODES: readonly (readonly [BlendMode, string])[] = [
  ['normal', 'Normal'],
  ['multiply', 'Multiply'],
  ['screen', 'Screen'],
  ['overlay', 'Overlay'],
  ['darken', 'Darken'],
  ['lighten', 'Lighten'],
  ['color-burn', 'Color burn'],
  ['color-dodge', 'Color dodge'],
  ['soft-light', 'Soft light'],
  ['hard-light', 'Hard light'],
  ['hue', 'Hue'],
  ['saturation', 'Saturation'],
  ['color', 'Color'],
  ['luminosity', 'Luminosity'],
];

export function blendSelect(value: BlendMode, onChange: Change<BlendMode>): Control<BlendMode> {
  return select(BLEND_MODES, value, onChange);
}

/* ------------------------------------------------------------------ */
/* Texture picker                                                      */
/* ------------------------------------------------------------------ */

/**
 * One document-level listener closes every open texture menu, so rebuilding the
 * inspector cannot accumulate listeners.
 *
 * Idempotent and exported: `inspector.ts` builds its own `.pr-tex` pickers (the
 * imported-asset ones, which need a delete affordance this module has no
 * business knowing about) and shares this closer rather than adding a
 * `document.body` listener per control — the inspector rebuilds its whole tree
 * on every selection change, so a per-control global listener is a leak that
 * grows with every click on the layer list.
 */
let menuCloserInstalled = false;
export function installMenuCloser(): void {
  if (menuCloserInstalled) return;
  menuCloserInstalled = true;
  document.addEventListener('pointerdown', (ev) => {
    for (const wrap of document.querySelectorAll<HTMLElement>('.pr-tex.is-open')) {
      if (wrap.contains(ev.target as Node)) continue;
      wrap.classList.remove('is-open');
      const menu = wrap.querySelector<HTMLElement>('.pr-tex-menu');
      if (menu) menu.hidden = true;
    }
  });
}

/**
 * Make a button + `.pr-tex-menu` pair behave like a listbox for the keyboard.
 *
 * The markup is a trigger button and a div of buttons, which announces as
 * "button" and nothing else, and the app's Tab handler does not reach into the
 * menu. This wires the arrow keys, Home/End and Escape, moves focus into the
 * menu on open and back to the trigger on close, and adds the roles that make
 * the open state audible. `inspector.ts` builds its own imported-asset picker
 * from the same markup and shares this.
 *
 * The caller owns `open`/`close` because the two pickers differ in what else
 * they do there (the imported one repopulates its list).
 */
export function wireTexMenuKeys(
  button: HTMLElement,
  menu: HTMLElement,
  isOpen: () => boolean,
  open: () => void,
  close: () => void,
): void {
  button.setAttribute('aria-haspopup', 'listbox');
  button.setAttribute('aria-expanded', 'false');
  menu.setAttribute('role', 'listbox');

  const items = (): HTMLElement[] => [...menu.querySelectorAll<HTMLElement>('.pr-tex-item')];
  const focusAt = (i: number): void => {
    const list = items();
    if (list.length === 0) return;
    const wrapped = ((i % list.length) + list.length) % list.length;
    list[wrapped].focus();
  };
  const step = (delta: number): void => {
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLElement);
    focusAt(at < 0 ? (delta > 0 ? 0 : list.length - 1) : at + delta);
  };

  on(button, 'keydown', (ev) => {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    ev.preventDefault();
    ev.stopPropagation();
    if (!isOpen()) open();
    focusAt(ev.key === 'ArrowDown' ? 0 : items().length - 1);
  });
  on(menu, 'keydown', (ev) => {
    switch (ev.key) {
      case 'ArrowDown':
        step(1);
        break;
      case 'ArrowUp':
        step(-1);
        break;
      case 'Home':
        focusAt(0);
        break;
      case 'End':
        focusAt(items().length - 1);
        break;
      case 'Escape':
        close();
        button.focus();
        break;
      default:
        return;
    }
    ev.preventDefault();
    ev.stopPropagation();
  });
}

/** Reflect open state on the trigger and give the menu items listbox roles. */
export function markTexMenuState(button: HTMLElement, menu: HTMLElement, open: boolean): void {
  button.setAttribute('aria-expanded', String(open));
  for (const item of menu.querySelectorAll<HTMLElement>('.pr-tex-item')) {
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(item.classList.contains('is-active')));
  }
}

/** Dropdown of texture swatches with thumbnails. */
export function textureSelect(
  value: TextureId,
  onChange: Change<TextureId>,
): Control<TextureId> {
  const thumb = el('span', { class: 'pr-tex-thumb' });
  const name = el('span', { class: 'pr-tex-name' });
  const button = el(
    'button',
    { class: 'pr-tex-button', attrs: { type: 'button' } },
    thumb,
    name,
    icon('chevron', 12),
  );
  const menu = el('div', { class: 'pr-tex-menu' });
  menu.hidden = true;

  let current = value;
  const paintButton = (): void => {
    thumb.style.backgroundImage = `url(${textureThumbUrl(current, 48)})`;
    name.textContent = TEXTURE_LABELS[current];
  };

  for (const id of TEXTURE_IDS) {
    const item = el(
      'button',
      { class: 'pr-tex-item', attrs: { type: 'button' }, dataset: { texture: id } },
      el('span', {
        class: 'pr-tex-thumb',
        style: { backgroundImage: `url(${textureThumbUrl(id, 48)})` },
      }),
      el('span', { class: 'pr-tex-name', text: TEXTURE_LABELS[id] }),
    );
    on(item, 'click', () => {
      current = id;
      paintButton();
      markActive();
      close();
      onChange(id, false);
    });
    menu.appendChild(item);
  }

  function markActive(): void {
    for (const item of menu.querySelectorAll<HTMLElement>('.pr-tex-item')) {
      item.classList.toggle('is-active', item.dataset.texture === current);
    }
    markTexMenuState(button, menu, !menu.hidden);
  }

  const wrap = el('div', { class: 'pr-tex' }, button, menu);
  const setOpen = (open: boolean): void => {
    menu.hidden = !open;
    wrap.classList.toggle('is-open', open);
    markTexMenuState(button, menu, open);
  };
  const close = (): void => setOpen(false);
  on(button, 'click', (ev) => {
    ev.stopPropagation();
    setOpen(menu.hidden);
  });
  on(menu, 'click', () => {
    // A click on an item closes the menu; put focus back where it started so
    // the next Tab continues from the picker rather than from <body>.
    button.focus();
  });
  wireTexMenuKeys(button, menu, () => !menu.hidden, () => setOpen(true), close);
  installMenuCloser();

  paintButton();
  markActive();
  return {
    el: wrap,
    set(v) {
      current = v;
      paintButton();
      markActive();
    },
  };
}

/* ------------------------------------------------------------------ */
/* Dash pattern                                                        */
/* ------------------------------------------------------------------ */

const DASH_PRESETS: Record<string, number[]> = {
  solid: [],
  dashed: [6, 4],
  dotted: [0.6, 3],
  'dash-dot': [8, 3, 0.6, 3],
};

function dashName(dash: readonly number[]): string {
  for (const [name, pattern] of Object.entries(DASH_PRESETS)) {
    if (pattern.length === dash.length && pattern.every((v, i) => v === dash[i])) return name;
  }
  return 'custom';
}

/** Dash preset dropdown + a custom `2, 4` field that appears for `custom`. */
export function dashControl(
  value: readonly number[],
  onChange: Change<number[]>,
): Control<readonly number[]> {
  const preset = el('select', { class: 'pr-select' });
  for (const [name] of Object.entries(DASH_PRESETS)) {
    preset.appendChild(
      el('option', { text: name[0].toUpperCase() + name.slice(1), attrs: { value: name } }),
    );
  }
  preset.appendChild(el('option', { text: 'Custom…', attrs: { value: 'custom' } }));

  const custom = el('input', {
    class: 'pr-text pr-dash-custom',
    attrs: { type: 'text', spellcheck: 'false', placeholder: '6, 4' },
  });

  const syncCustomVisibility = (name: string): void => {
    custom.hidden = name !== 'custom';
  };

  on(preset, 'change', () => {
    const name = preset.value;
    syncCustomVisibility(name);
    if (name === 'custom') {
      custom.focus();
      onChange(parseDash(custom.value), false);
    } else {
      onChange([...(DASH_PRESETS[name] ?? [])], false);
    }
  });
  on(custom, 'change', () => onChange(parseDash(custom.value), false));

  const wrap = el('div', { class: 'pr-dash' }, preset, custom);
  const set = (v: readonly number[]): void => {
    const name = dashName(v);
    preset.value = name;
    syncCustomVisibility(name);
    if (document.activeElement !== custom) custom.value = v.join(', ');
  };
  set(value);
  return { el: wrap, set };
}

function parseDash(text: string): number[] {
  return text
    .split(/[\s,]+/)
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n >= 0);
}

/* ------------------------------------------------------------------ */
/* Colour list (symbol colour filter)                                  */
/* ------------------------------------------------------------------ */

/** Editable list of `#rrggbb` values; empty means "no filter" (`null`). */
export function colorListInput(
  value: readonly string[] | null,
  onChange: Change<string[] | null>,
  suggestions: readonly string[] = [],
): Control<readonly string[] | null> {
  const field = el('input', {
    class: 'pr-text',
    attrs: { type: 'text', spellcheck: 'false', placeholder: 'any colour' },
  });
  field.value = value ? value.join(', ') : '';
  const chips = el('div', { class: 'pr-chips' });

  const parse = (): string[] | null => {
    const list = field.value
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => normalizeHex(s, ''))
      .filter((s) => s.length === 7);
    return list.length ? list : null;
  };
  on(field, 'change', () => onChange(parse(), false));

  for (const hex of suggestions) {
    const chip = el('button', {
      class: 'pr-chip',
      attrs: { type: 'button', title: `add ${hex}` },
      style: { background: hex },
    });
    on(chip, 'click', () => {
      const list = parse() ?? [];
      if (!list.includes(hex)) list.push(hex);
      field.value = list.join(', ');
      onChange(list, false);
    });
    chips.appendChild(chip);
  }

  const wrap = el('div', { class: 'pr-colorlist' }, field, chips);
  return {
    el: wrap,
    set(v) {
      if (document.activeElement === field) return;
      field.value = v ? v.join(', ') : '';
    },
  };
}
