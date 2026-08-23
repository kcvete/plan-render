/**
 * Right panel — the style inspector.
 *
 * Two tabs: **Layer** (the selected layer's `LayerStyle`) and **Page**
 * (`background` + `post`). The control tree is built once per selection and then
 * only *synced* on project changes, so replacing the project underneath (preset
 * applied, JSON imported, undo) never yanks focus out of a slider mid-drag.
 *
 * The Layer tab has three parts:
 *
 *  1. **Colours** — the layer's own colour census straight out of the extractor
 *     (distinct fill / stroke colours with counts), each with a
 *     *+ Rule from colour* button. This is how a CAD layer that mixes materials
 *     gets taken apart: `skica hatchi` alone holds 43,642 pink hatch strokes,
 *     the green area fills and the filled tree discs.
 *  2. The layer's own style controls, including **Fill shapes** — the
 *     `fillOverride` escape hatch for layers whose polygons are stroke-only.
 *  3. **Colour rules** — a collapsible card per sub-rule, each with the same
 *     full set of style controls, reorderable and deletable. A card shows the
 *     *effective* style (layer merged with the rule's patch) but writes only
 *     into the rule's patch.
 *
 * The tree is rebuilt when the rule *structure* changes (a rule added, removed,
 * reordered, or re-matched); a rule's style edits only sync, so dragging a
 * slider inside a rule card is as smooth as dragging one on the layer.
 */

import {
  deleteImportedSpriteSet,
  deleteImportedTexture,
  importSpriteSet,
  importTexture,
  importedThumbUrl,
  importsAreSessionOnly,
  listImportedSpriteSets,
  listImportedTextures,
  loadImportedAssets,
  onImportedAssetsChanged,
  previewTile,
} from '../assets/imported';
import {
  defaultClip,
  itemAcceptsFill,
  layerRules,
  matchesRule,
  patchRuleStyle,
  resolveFillOverride,
  resolvePattern,
  resolveStrokeMode,
  ruleFromColor,
  ruleLayerStyle,
  styleFor,
} from '../core/project';
import { PATTERN_IDS, PATTERN_INFO, patternPreset } from '../assets/patterns';
import type {
  DeepPartial,
  BlendMode,
  ClipStyle,
  ClipTargets,
  FillOverride,
  HatchPatternId,
  LayerRule,
  LayerStyle,
  PatternStyle,
  PlanDocument,
  PlanItem,
  SeamlessMode,
  ShadowStyle,
  SpriteSetId,
  SpriteSetRef,
  TextureId,
  TextureRef,
} from '../types';
import {
  blendSelect,
  checkbox,
  colorInput,
  colorListInput,
  dashControl,
  installMenuCloser,
  row,
  section,
  segmented,
  select,
  slider,
  seedInput,
  wideRow,
  type Control,
} from './controls';
import { clear, el, icon, on } from './dom';
import {
  TEXTURE_IDS,
  TEXTURE_LABELS,
  clearTextureThumbCache,
  textureThumbUrl,
} from './textureThumbs';
import { createAnnotationPanel, type AnnotationPanel } from './pageTab';
import { installPaletteSource } from './palette';
import type { Store } from './store';

export interface Inspector {
  el: HTMLElement;
  rebuild(): void;
  sync(): void;
  destroy(): void;
}

/** Colours the sample plan uses for tree discs — offered as filter chips. */
const TREE_COLOR_SUGGESTIONS = ['#436426', '#6da33e', '#afd9aa'];

const SPRITE_SETS: readonly (readonly [SpriteSetId, string])[] = [
  ['mixed', 'Mixed'],
  ['broadleaf', 'Broadleaf'],
  ['conifer', 'Conifer'],
  ['olive', 'Olive'],
  ['shrub', 'Shrub'],
];

/**
 * How `fill.tint` applies `fill.color` over a texture.
 *
 * `'palette'` is the default because it is the one that matches the label: it
 * re-tints every texel around the tile's own base colour, so pulling a ground
 * texture towards white actually lightens it. `'hue'` is the original
 * luminance-preserving composite, kept because the shipped presets were tuned
 * against it.
 */
const TINT_MODES: readonly (readonly ['palette' | 'hue', string])[] = [
  ['palette', 'Re-tint (palette)'],
  ['hue', 'Recolour (hue)'],
];

const FILL_OVERRIDES: readonly (readonly [FillOverride, string])[] = [
  ['source', 'As in PDF'],
  ['closed', 'Closed paths'],
  ['all', 'All (auto-close)'],
];

/**
 * Match tolerances offered on a rule card.
 *
 * A `select` rather than a slider on purpose: changing a match re-partitions the
 * layer's items, which rebuilds the card tree — fine on a discrete `change`
 * event, hostile in the middle of a drag.
 */
const TOLERANCES: readonly (readonly [string, string])[] = [
  ['0.001', 'Exact'],
  ['0.08', 'Close'],
  ['0.2', 'Loose'],
  ['0.35', 'Very loose'],
];

const MATCH_KINDS: readonly (readonly ['any' | 'fill' | 'stroke', string])[] = [
  ['any', 'Fill or stroke'],
  ['fill', 'Filled items'],
  ['stroke', 'Stroked items'],
];

/* ------------------------------------------------------------------ */
/* Imported textures and sprite sets                                   */
/* ------------------------------------------------------------------ */

/**
 * The pickers below are the whole user-facing surface of
 * `src/assets/imported.ts`: an `+ Import…` entry at the bottom of the texture
 * dropdown (also fed by dropping a file straight onto the picker), a small
 * dialog that previews the tile 2 × 2 before committing, and the imported
 * entries themselves — thumbnail, name, delete — listed under the built-ins.
 *
 * They deliberately do not extend `controls.ts#textureSelect`: that control is a
 * pure value widget, and folding an asynchronous import, a modal and a delete
 * confirmation into it would make every other caller pay for them.
 */

const SEAMLESS_MODES: readonly (readonly [SeamlessMode, string])[] = [
  ['blend', 'Blend seams'],
  ['mirror', 'Mirror'],
  ['none', 'Use as-is'],
];

const SEAMLESS_HINTS: Record<SeamlessMode, string> = {
  blend:
    'Offsets the image by half a tile so the wrap is exact, then heals the seam that lands in the middle.',
  mirror: 'Mirrors the image into four quadrants. Always seamless, but visibly symmetric.',
  none: 'Use the image exactly as uploaded — right for art that already tiles.',
};

/* ------------------------------------------------------------------ */
/* Control-tree disposers                                              */
/* ------------------------------------------------------------------ */

/**
 * Subscriptions owned by the control tree currently on screen.
 *
 * The inspector rebuilds that whole tree on every selection change and on every
 * structural edit, and the controls it builds are plain functions with no
 * disposal hook of their own — so anything they subscribe to *outside* their own
 * DOM (an asset-store broadcast, a global listener) outlives the tree that made
 * it. This is the sink: a control calls {@link registerTreeDisposer}, and
 * `rebuild()` runs and clears the list before it builds the next tree.
 *
 * Ambient rather than a parameter for the same reason `installPaletteSource` is:
 * threading a disposer bag through eight layers of builder functions to reach
 * two call sites is worse than the module-level variable, and the inspector is a
 * singleton in practice.
 */
let treeDisposers: (() => void)[] = [];

function registerTreeDisposer(off: () => void): void {
  treeDisposers.push(off);
}

/** Drop everything the previous control tree subscribed to. */
function disposeTree(): void {
  const list = treeDisposers;
  treeDisposers = [];
  for (const off of list) {
    try {
      off();
    } catch (err) {
      console.warn('plan-render: inspector disposer failed', err);
    }
  }
}

/**
 * A dismissable modal card. Returns its close function.
 *
 * Modal to the keyboard as well as to the eye: it is a labelled
 * `role=dialog`, focus moves into it on open and back to whatever opened it
 * on close, and Tab cycles inside it instead of walking the page behind.
 * Without that a screen-reader user is dropped into a dialog they were never
 * told about, with the whole app still tabbable underneath.
 */
function modal(title: string, body: HTMLElement, foot: HTMLElement): () => void {
  const card = el(
    'div',
    { class: 'pr-modal' },
    el('div', { class: 'pr-modal-head', text: title }),
    el('div', { class: 'pr-modal-body' }, body),
    el('div', { class: 'pr-modal-foot' }, foot),
  );
  const backdrop = el('div', { class: 'pr-modal-backdrop' }, card);
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-label', title);
  const opener = document.activeElement as HTMLElement | null;
  const focusable = (): HTMLElement[] =>
    [...card.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex]')].filter(
      (c) => !c.hasAttribute('disabled') && c.tabIndex !== -1,
    );
  const offKey = on(document.body, 'keydown', (ev) => {
    if (ev.key === 'Escape') {
      close();
      return;
    }
    if (ev.key !== 'Tab') return;
    const list = focusable();
    if (list.length === 0) return;
    const first = list[0];
    const last = list[list.length - 1];
    const at = document.activeElement;
    if (!card.contains(at)) {
      ev.preventDefault();
      (ev.shiftKey ? last : first).focus();
    } else if (ev.shiftKey && at === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && at === last) {
      ev.preventDefault();
      first.focus();
    }
  });
  function close(): void {
    offKey();
    backdrop.remove();
    opener?.focus?.();
  }
  on(backdrop, 'click', (ev) => {
    if (ev.target === backdrop) close();
  });
  document.body.appendChild(backdrop);
  focusable()[0]?.focus();
  return close;
}

function modalButton(label: string, primary: boolean, onClick: () => void): HTMLButtonElement {
  const btn = el('button', {
    class: primary ? 'pr-btn pr-btn-primary' : 'pr-btn',
    attrs: { type: 'button' },
    text: label,
  });
  on(btn, 'click', onClick);
  return btn;
}

/** Open the OS file picker. Resolves with `[]` when the user cancels. */
function pickFiles(multiple: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = el('input', {
      class: 'pr-hidden-file',
      attrs: { type: 'file', accept: 'image/*', multiple },
    });
    document.body.appendChild(input);
    const done = (files: File[]): void => {
      input.remove();
      resolve(files);
    };
    on(input, 'change', () => done(input.files ? [...input.files] : []));
    on(input as EventTarget, 'cancel', () => done([]));
    input.click();
  });
}

function imageFilesOf(transfer: DataTransfer | null): File[] {
  if (!transfer) return [];
  return [...transfer.files].filter((f) => f.type.startsWith('image/'));
}

function baseName(file: File): string {
  return file.name.replace(/\.[a-z0-9]+$/i, '') || file.name;
}

/**
 * The texture import dialog: name, seamless mode, and the candidate tile drawn
 * 2 × 2 so a seam has somewhere to show itself.
 */
function openTextureImport(file: File, onDone: (ref: TextureRef) => void): void {
  let mode: SeamlessMode = 'blend';
  let token = 0;

  const preview = el('div', { class: 'pr-tile-preview' });
  const hint = el('p', { class: 'pr-hint', text: SEAMLESS_HINTS.blend });
  const status = el('p', { class: 'pr-hint', text: 'Preparing…' });
  const nameInput = el('input', {
    class: 'pr-text',
    attrs: { type: 'text', value: baseName(file), spellcheck: 'false' },
  });
  const modeSelect = select(SEAMLESS_MODES, mode, (v) => {
    mode = v;
    hint.textContent = SEAMLESS_HINTS[v];
    void repaint();
  });

  async function repaint(): Promise<void> {
    const mine = ++token;
    status.textContent = 'Preparing…';
    try {
      const url = await previewTile(file, mode, 256);
      if (mine !== token) return;
      preview.style.backgroundImage = `url(${url})`;
      status.textContent = 'Shown tiled 2 × 2 — look along the middle lines.';
    } catch (err) {
      if (mine !== token) return;
      status.textContent = `Could not read this image: ${String(err)}`;
    }
  }
  void repaint();

  const body = el('div', {}, preview, status, row('Name', nameInput), row('Tiling', modeSelect.el), hint);
  if (importsAreSessionOnly()) {
    body.appendChild(
      el('p', {
        class: 'pr-hint',
        text: 'This browser is not letting the page store data — the import will last only until you reload.',
        style: { color: 'var(--pr-danger)' },
      }),
    );
  }
  const importBtn = modalButton('Import', true, () => {
    importBtn.disabled = true;
    importBtn.textContent = 'Importing…';
    void importTexture(file, { name: nameInput.value, seamless: mode })
      .then((ref) => {
        close();
        onDone(ref);
      })
      .catch((err: unknown) => {
        importBtn.disabled = false;
        importBtn.textContent = 'Import';
        status.textContent = `Import failed: ${String(err)}`;
      });
  });
  const foot = el(
    'div',
    { class: 'pr-modal-actions' },
    modalButton('Cancel', false, () => close()),
    importBtn,
  );
  const close = modal('Import texture', body, foot);
}

/** The sprite-set import dialog: name, auto-shadow, and every sprite's preview. */
function openSpriteImport(files: File[], onDone: (ref: SpriteSetRef) => void): void {
  let autoShadow = true;
  const strip = el('div', { class: 'pr-sprite-strip' });
  for (const file of files) {
    const url = URL.createObjectURL(file);
    strip.appendChild(
      el('span', {
        class: 'pr-sprite-chip',
        style: { backgroundImage: `url(${url})` },
        title: file.name,
      }),
    );
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  const status = el('p', {
    class: 'pr-hint',
    text:
      `${files.length} sprite${files.length === 1 ? '' : 's'} — transparent borders are trimmed` +
      ' and each canopy radius is measured from its own alpha.',
  });
  const nameInput = el('input', {
    class: 'pr-text',
    attrs: { type: 'text', value: baseName(files[0] as File), spellcheck: 'false' },
  });
  const shadowBox = checkbox('Add a soft ground shadow', autoShadow, (v) => {
    autoShadow = v;
  });

  const body = el('div', {}, strip, status, row('Name', nameInput), wideRow(shadowBox.el));
  const importBtn = modalButton('Import', true, () => {
    importBtn.disabled = true;
    importBtn.textContent = 'Importing…';
    void importSpriteSet(files, { name: nameInput.value, autoShadow })
      .then((ref) => {
        close();
        onDone(ref);
      })
      .catch((err: unknown) => {
        importBtn.disabled = false;
        importBtn.textContent = 'Import';
        status.textContent = `Import failed: ${String(err)}`;
      });
  });
  const foot = el(
    'div',
    { class: 'pr-modal-actions' },
    modalButton('Cancel', false, () => close()),
    importBtn,
  );
  const close = modal('Import tree sprites', body, foot);
}

interface AssetMenuEntry {
  id: string;
  label: string;
  thumb: string | null;
  swatch?: string;
  /** Imported entries can be removed; built-ins cannot. */
  onDelete?: () => void;
}

/**
 * Shared dropdown body for the two importable pickers.
 *
 * The menu is rebuilt whenever the store changes, so an import that lands while
 * the menu is open appears in it. The subscription unhooks itself once the
 * control leaves the document — the inspector rebuilds its whole control tree on
 * every selection change and has no per-control disposal hook.
 */
function assetSelect<T extends string>(opts: {
  value: T;
  entries: () => AssetMenuEntry[];
  importLabel: string;
  onImport: () => void;
  onDrop: (files: File[]) => void;
  onChange: (value: T) => void;
}): Control<T> {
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
  const wrap = el('div', { class: 'pr-tex' }, button, menu);

  let current = opts.value;

  const close = (): void => {
    menu.hidden = true;
    wrap.classList.remove('is-open');
  };

  function paintButton(): void {
    const entry = opts.entries().find((e) => e.id === current);
    // Order matters: `background` is a shorthand, so writing it after
    // `backgroundImage` would erase the image we just set.
    if (entry?.thumb) {
      thumb.style.background = '';
      thumb.style.backgroundImage = `url(${entry.thumb})`;
    } else {
      thumb.style.backgroundImage = '';
      thumb.style.background = entry?.swatch ?? '#3a3f47';
    }
    name.textContent = entry?.label ?? current;
  }

  function markActive(): void {
    for (const item of menu.querySelectorAll<HTMLElement>('.pr-tex-item')) {
      item.classList.toggle('is-active', item.dataset.texture === current);
    }
  }

  function rebuild(): void {
    clear(menu);
    let separated = false;
    for (const entry of opts.entries()) {
      if (entry.onDelete && !separated) {
        separated = true;
        menu.appendChild(el('div', { class: 'pr-tex-sep', text: 'Imported' }));
      }
      const swatch = el('span', {
        class: 'pr-tex-thumb',
        style: entry.thumb
          ? { backgroundImage: `url(${entry.thumb})` }
          : { background: entry.swatch ?? '#3a3f47' },
      });
      const item = el(
        'button',
        { class: 'pr-tex-item', attrs: { type: 'button' }, dataset: { texture: entry.id } },
        swatch,
        el('span', { class: 'pr-tex-name', text: entry.label }),
      );
      on(item, 'click', () => {
        current = entry.id as T;
        paintButton();
        markActive();
        close();
        opts.onChange(current);
      });
      const remove = entry.onDelete;
      if (remove) {
        const del = el('span', {
          class: 'pr-tex-del',
          text: '×',
          title: `Delete “${entry.label}”`,
        });
        on(del, 'click', (ev) => {
          ev.stopPropagation();
          remove();
        });
        item.appendChild(del);
      }
      menu.appendChild(item);
    }
    const add = el(
      'button',
      { class: 'pr-tex-item pr-tex-add', attrs: { type: 'button' } },
      icon('plus', 14),
      el('span', { class: 'pr-tex-name', text: opts.importLabel }),
    );
    on(add, 'click', () => {
      close();
      opts.onImport();
    });
    menu.appendChild(add);
    markActive();
  }

  on(button, 'click', (ev) => {
    ev.stopPropagation();
    menu.hidden = !menu.hidden;
    wrap.classList.toggle('is-open', !menu.hidden);
  });
  // The *shared* outside-click closer, not one of our own: this function runs
  // once per asset picker per inspector rebuild, and a `document.body` listener
  // added here would never be removed — every click on the layer list left
  // another one behind, holding its whole detached control tree alive.
  installMenuCloser();

  // `stopPropagation` matters as much as `preventDefault`: the app root has its
  // own drop handler for opening a PDF, and without this an image dropped on the
  // picker reaches it and comes back as "That was not a PDF".
  for (const type of ['dragenter', 'dragover'] as const) {
    on(wrap, type, (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      wrap.classList.add('is-drop');
    });
  }
  on(wrap, 'dragleave', () => wrap.classList.remove('is-drop'));
  on(wrap, 'drop', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    wrap.classList.remove('is-drop');
    const files = imageFilesOf(ev.dataTransfer);
    if (files.length > 0) opts.onDrop(files);
  });

  const off = onImportedAssetsChanged(() => {
    if (!wrap.isConnected) {
      off();
      return;
    }
    rebuild();
    paintButton();
  });
  // Belt and braces: the self-unhook above only fires on the *next* broadcast,
  // which may never come, so the inspector also drops it on its next rebuild.
  // See `registerTreeDisposer`.
  registerTreeDisposer(off);

  rebuild();
  paintButton();
  return {
    el: wrap,
    set(v) {
      current = v;
      paintButton();
      markActive();
    },
  };
}

async function confirmDelete(what: string, remove: () => Promise<void>): Promise<void> {
  const question = `Delete “${what}”? Layers using it fall back to a built-in.`;
  if (typeof confirm === 'function' && !confirm(question)) return;
  await remove();
  clearTextureThumbCache();
}

/** Texture dropdown with the built-ins, the imports, and `+ Import texture…`. */
function importableTextureSelect(
  value: TextureId,
  onChange: (v: TextureId) => void,
): Control<TextureId> {
  const start = (files: File[]): void => {
    const file = files[0];
    if (file) {
      openTextureImport(file, (ref) => {
        control.set(ref.id);
        onChange(ref.id);
      });
    }
  };
  const control = assetSelect<TextureId>({
    value,
    importLabel: 'Import texture…',
    entries: () => [
      ...TEXTURE_IDS.map((id) => ({
        id,
        label: TEXTURE_LABELS[id],
        thumb: textureThumbUrl(id, 48),
      })),
      ...listImportedTextures().map((ref) => ({
        id: ref.id,
        label: ref.name,
        thumb: importedThumbUrl(ref.id),
        onDelete: () => void confirmDelete(ref.name, () => deleteImportedTexture(ref.id)),
      })),
    ],
    onImport: () => void pickFiles(false).then(start),
    onDrop: start,
    onChange,
  });
  // The picker is the first thing that needs the store, so it is what triggers
  // hydration; the subscription inside `assetSelect` repaints when it lands.
  void loadImportedAssets();
  return control;
}

/** Sprite-set dropdown with the built-in families plus imported PNG sets. */
function importableSpriteSelect(
  value: SpriteSetId,
  onChange: (v: SpriteSetId) => void,
): Control<SpriteSetId> {
  const start = (files: File[]): void => {
    if (files.length > 0) {
      openSpriteImport(files, (ref) => {
        control.set(ref.id);
        onChange(ref.id);
      });
    }
  };
  const control = assetSelect<SpriteSetId>({
    value,
    importLabel: 'Import sprites…',
    entries: () => [
      ...SPRITE_SETS.map(([id, label]) => ({ id, label, thumb: null, swatch: '#4c6338' })),
      ...listImportedSpriteSets().map((ref) => ({
        id: ref.id,
        label: `${ref.name} (${ref.count})`,
        thumb: importedThumbUrl(ref.id),
        onDelete: () => void confirmDelete(ref.name, () => deleteImportedSpriteSet(ref.id)),
      })),
    ],
    onImport: () => void pickFiles(true).then(start),
    onDrop: start,
    onChange,
  });
  void loadImportedAssets();
  return control;
}

/* ------------------------------------------------------------------ */
/* Colour census                                                       */
/* ------------------------------------------------------------------ */

export interface ColorStat {
  color: string;
  count: number;
}

/** What the extractor recorded about one set of items. */
export interface ColorCensus {
  fills: ColorStat[];
  strokes: ColorStat[];
  /** Items the PDF fills (`kind` `'fill'` / `'fillstroke'`). */
  fillItems: number;
  /** Items the PDF strokes. */
  strokeItems: number;
  /**
   * Items a styled fill would actually paint under `fillOverride: 'source'` —
   * source fills plus stroke-only paths that already enclose an area. Zero here
   * is what the "no fillable shapes" hint keys on.
   */
  fillableItems: number;
  total: number;
}

function emptyCensus(): ColorCensus {
  return { fills: [], strokes: [], fillItems: 0, strokeItems: 0, fillableItems: 0, total: 0 };
}

function censusOf(items: readonly PlanItem[]): ColorCensus {
  const fills = new Map<string, number>();
  const strokes = new Map<string, number>();
  let fillItems = 0;
  let strokeItems = 0;
  let fillableItems = 0;
  for (const item of items) {
    if (item.kind === 'fill' || item.kind === 'fillstroke') {
      fillItems++;
      if (item.fillColor) fills.set(item.fillColor, (fills.get(item.fillColor) ?? 0) + 1);
    }
    if (item.kind === 'stroke' || item.kind === 'fillstroke') {
      strokeItems++;
      if (item.strokeColor) strokes.set(item.strokeColor, (strokes.get(item.strokeColor) ?? 0) + 1);
    }
    // Same test the renderer paints by, so the hint can never contradict it —
    // `objekti` is 13 stroke-only outlines that *do* fill, because they close.
    if (itemAcceptsFill(item, 'source')) fillableItems++;
  }
  const rank = (m: Map<string, number>): ColorStat[] =>
    [...m.entries()].sort((a, b) => b[1] - a[1]).map(([color, count]) => ({ color, count }));
  return {
    fills: rank(fills),
    strokes: rank(strokes),
    fillItems,
    strokeItems,
    fillableItems,
    total: items.length,
  };
}

/**
 * `doc -> layerId -> census`. The census is a scan of every item on the layer
 * (44k on `skica hatchi`) and the answer only depends on the document, so it is
 * computed once and kept for as long as the document is alive.
 */
const censusCache = new WeakMap<PlanDocument, Map<string, ColorCensus>>();

function layerCensus(doc: PlanDocument, layerId: string): ColorCensus {
  let byLayer = censusCache.get(doc);
  if (!byLayer) {
    byLayer = new Map();
    censusCache.set(doc, byLayer);
  }
  let census = byLayer.get(layerId);
  if (!census) {
    census = censusOf(doc.items.filter((i) => i.layerId === layerId));
    byLayer.set(layerId, census);
  }
  return census;
}

/* ------------------------------------------------------------------ */

export function createInspector(store: Store): Inspector {
  // Every `colorInput` in the app — here, in the rule cards, in the top bar —
  // reads the document palette and the project's recent colours from this one
  // ambient source. See `src/ui/palette.ts` for why it is not a parameter.
  const offPalette = installPaletteSource(store);
  const body = el('div', { class: 'pr-panel-body pr-inspector' });
  const title = el('h2', { text: 'Style' });
  const subtitle = el('span', { class: 'pr-hint' });

  const tabs = segmented(
    [
      ['layer', 'Layer'],
      ['page', 'Page'],
    ] as const,
    'layer',
    (v) => store.setTab(v),
  );

  const root = el(
    'div',
    { class: 'pr-panel pr-panel-right' },
    el('header', { class: 'pr-panel-head' }, title, subtitle),
    el('div', { class: 'pr-tabs' }, tabs.el),
    body,
  );

  /** Sync callbacks registered by the currently-built control tree. */
  let syncers: ((style: LayerStyle) => void)[] = [];
  let pageSyncers: (() => void)[] = [];
  let builtFor: string | null = null;
  let builtTab: 'layer' | 'page' | null = null;
  /** The Page tab's annotation block, alive only while that tab is built. */
  let annotations: AnnotationPanel | null = null;
  /** Rule ids + matches the current tree was built for — see {@link sync}. */
  let builtRules = '';
  /** Card to open on the next rebuild (the rule the user just created). */
  let openRuleId: string | null = null;

  /** Identity of everything about the rules that changes the control *tree*. */
  function ruleStructure(style: LayerStyle | null): string {
    if (!style) return '';
    return JSON.stringify(layerRules(style).map((r) => [r.id, r.match]));
  }

  function rebuild(): void {
    const state = store.get();
    clear(body);
    disposeTree();
    annotations?.destroy();
    annotations = null;
    syncers = [];
    pageSyncers = [];
    builtFor = state.selectedLayerId;
    builtTab = state.tab;
    tabs.set(state.tab);

    if (state.tab === 'page') {
      title.textContent = 'Page';
      subtitle.textContent = 'background, grade & annotations';
      builtRules = '';
      buildPage();
      return;
    }

    const doc = state.doc;
    const layerId = state.selectedLayerId;
    const layer = doc && layerId ? doc.layerById.get(layerId) : null;
    if (!doc || !layer || !state.project) {
      title.textContent = 'Style';
      subtitle.textContent = '';
      builtRules = '';
      body.appendChild(el('p', { class: 'pr-empty', text: 'Select a layer to style it.' }));
      return;
    }

    title.textContent = layer.name;
    subtitle.textContent = `${layer.itemCount.toLocaleString()} items`;
    builtRules = ruleStructure(styleFor(state.project, layer.id));
    buildLayer(layer.id, doc);
    sync();
  }

  /* ------------------------------------------------------------------ */
  /* Layer tab                                                           */
  /* ------------------------------------------------------------------ */

  function buildLayer(layerId: string, doc: PlanDocument): void {
    const patch = (p: DeepPartial<LayerStyle>, continuous = false): void =>
      store.patchStyle(layerId, p, { continuous });
    const style = styleFor(store.get().project!, layerId);
    const census = layerCensus(doc, layerId);

    /* --- header: visible + opacity --- */
    const visibleCtl = checkbox('Visible', style.visible, (v) => patch({ visible: v }));
    const opacityCtl = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: style.opacity,
      onChange: (v, c) => patch({ opacity: v }, c),
    });
    syncers.push((s) => {
      visibleCtl.set(s.visible);
      opacityCtl.set(s.opacity);
    });
    body.appendChild(
      el('div', { class: 'pr-block' }, wideRow(visibleCtl.el), row('Opacity', opacityCtl.el)),
    );

    /* --- colour census --- */
    body.appendChild(buildCensusSection(layerId, census));

    /* --- the layer's own style --- */
    const controls = buildStyleControls(style, patch, { census, layerId });
    for (const node of controls.els) body.appendChild(node);
    syncers.push(controls.sync);

    /* --- sub-rules --- */
    body.appendChild(buildRulesSection(layerId, style, doc));
  }

  /**
   * The colour census: every distinct fill / stroke colour the extractor saw on
   * this layer, with a swatch, a count, and the button that turns it into a
   * sub-rule.
   */
  function buildCensusSection(layerId: string, census: ColorCensus): HTMLElement {
    const sec = section('Colours', { open: true });
    sec.setBadge(String(census.fills.length + census.strokes.length));

    const addRule = (color: string, channel: 'fill' | 'stroke'): void => {
      const current = store.get().project;
      if (!current) return;
      const rule = ruleFromColor(color, channel);
      openRuleId = rule.id;
      store.patchStyle(layerId, { rules: [...layerRules(styleFor(current, layerId)), rule] });
    };

    const group = (label: string, stats: ColorStat[], channel: 'fill' | 'stroke'): HTMLElement => {
      const rows = el('div', { style: { display: 'grid', gap: '3px', marginBottom: '6px' } });
      rows.appendChild(
        el('div', { class: 'pr-hint', text: label, style: { marginBottom: '2px' } }),
      );
      if (stats.length === 0) {
        rows.appendChild(el('div', { class: 'pr-hint', text: 'none' }));
        return rows;
      }
      for (const stat of stats) {
        const swatch = el('span', {
          style: {
            width: '14px',
            height: '14px',
            borderRadius: '3px',
            flex: '0 0 auto',
            background: stat.color,
            boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.18)',
          },
        });
        const button = el('button', {
          class: 'pr-mini-btn',
          text: '+ Rule',
          attrs: { type: 'button', title: `New rule matching ${stat.color}` },
        });
        on(button, 'click', () => addRule(stat.color, channel));
        rows.appendChild(
          el(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
            swatch,
            el('code', {
              text: stat.color,
              style: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
            }),
            el('span', {
              class: 'pr-hint',
              text: `×${stat.count.toLocaleString()}`,
              style: { flex: '1 1 auto' },
            }),
            button,
          ),
        );
      }
      return rows;
    };

    sec.body.append(
      group('Fill colours', census.fills, 'fill'),
      group('Stroke colours', census.strokes, 'stroke'),
    );
    if (census.fills.length + census.strokes.length > 1) {
      sec.body.appendChild(
        el('p', {
          class: 'pr-hint',
          text: 'This layer mixes colour classes. Make a rule per colour to give each its own material.',
        }),
      );
    }
    // Keep the badge honest when rules are added from elsewhere.
    return sec.el;
  }

  /* ------------------------------------------------------------------ */
  /* Sub-rule cards                                                      */
  /* ------------------------------------------------------------------ */

  function buildRulesSection(
    layerId: string,
    style: LayerStyle,
    doc: PlanDocument,
  ): HTMLElement {
    const rules = layerRules(style);
    const sec = section('Colour rules', { open: rules.length > 0 });
    sec.setBadge(rules.length ? String(rules.length) : null);

    const writeRules = (next: LayerRule[], continuous = false): void => {
      store.patchStyle(layerId, { rules: next }, { continuous });
    };
    const currentRules = (): LayerRule[] => {
      const project = store.get().project;
      return project ? [...layerRules(styleFor(project, layerId))] : [];
    };

    if (rules.length === 0) {
      sec.body.appendChild(
        el('p', {
          class: 'pr-hint',
          text: 'No rules — the whole layer paints with the style above. Add one from the Colours list.',
        }),
      );
      return sec.el;
    }

    // Which items each rule claims, so a card can report its own reach and grey
    // out fill controls that have nothing to fill. First match wins, exactly as
    // the renderer resolves it.
    const claimed = splitCensus(doc, layerId, rules);

    rules.forEach((rule, index) => {
      sec.body.appendChild(
        buildRuleCard(layerId, rule, index, rules.length, claimed.get(rule.id) ?? emptyCensus(), {
          writeRules,
          currentRules,
        }),
      );
    });
    return sec.el;
  }

  function buildRuleCard(
    layerId: string,
    rule: LayerRule,
    index: number,
    count: number,
    census: ColorCensus,
    ops: {
      writeRules(next: LayerRule[], continuous?: boolean): void;
      currentRules(): LayerRule[];
    },
  ): HTMLElement {
    /** Replace this rule (by id) with `next`, keeping the rest of the list. */
    const replace = (next: LayerRule, continuous = false): void => {
      ops.writeRules(
        ops.currentRules().map((r) => (r.id === rule.id ? next : r)),
        continuous,
      );
    };
    const patchMatch = (p: Partial<LayerRule['match']>): void => {
      const current = ops.currentRules().find((r) => r.id === rule.id) ?? rule;
      replace({ ...current, match: { ...current.match, ...p } });
    };
    const patch = (p: DeepPartial<LayerStyle>, continuous = false): void => {
      const current = ops.currentRules().find((r) => r.id === rule.id) ?? rule;
      replace(patchRuleStyle(current, p), continuous);
    };

    const sec = section(rule.name, { open: openRuleId === rule.id });
    sec.setBadge(`${census.total.toLocaleString()} items`);

    /* --- header: name + reorder + delete --- */
    const nameField = el('input', {
      class: 'pr-text',
      attrs: { type: 'text', spellcheck: 'false', value: rule.name },
    });
    const commitName = (): void => {
      const current = ops.currentRules().find((r) => r.id === rule.id) ?? rule;
      const name = nameField.value.trim() || current.name;
      nameField.value = name;
      replace({ ...current, name });
      sec.el.querySelector('.pr-section-title')!.textContent = name;
    };
    on(nameField, 'change', commitName);
    on(nameField, 'keydown', (ev) => {
      if (ev.key === 'Enter') nameField.blur();
    });

    const move = (delta: number): void => {
      const list = ops.currentRules();
      const from = list.findIndex((r) => r.id === rule.id);
      const to = from + delta;
      if (from < 0 || to < 0 || to >= list.length) return;
      const [moved] = list.splice(from, 1);
      list.splice(to, 0, moved);
      ops.writeRules(list);
    };
    const up = miniButton('↑', 'Move earlier (matched first)', () => move(-1), index === 0);
    const down = miniButton('↓', 'Move later', () => move(1), index === count - 1);
    const del = miniButton('✕', 'Delete rule', () => {
      ops.writeRules(ops.currentRules().filter((r) => r.id !== rule.id));
    });

    sec.body.append(
      row('Name', nameField),
      wideRow(
        el(
          'div',
          { style: { display: 'flex', gap: '4px', justifyContent: 'flex-end' } },
          up,
          down,
          del,
        ),
      ),
    );

    /* --- match --- */
    const kindCtl = select(MATCH_KINDS, rule.match.kind ?? 'any', (v) =>
      patchMatch({ kind: v }),
    );
    const fillColors = colorListInput(
      rule.match.fillColor ?? null,
      (v) => patchMatch({ fillColor: v ?? undefined }),
      TREE_COLOR_SUGGESTIONS,
    );
    const strokeColors = colorListInput(rule.match.strokeColor ?? null, (v) =>
      patchMatch({ strokeColor: v ?? undefined }),
    );
    const tolerance = select(
      TOLERANCES,
      nearestTolerance(rule.match.tolerance),
      (v) => patchMatch({ tolerance: Number(v) }),
    );
    sec.body.append(
      el(
        'div',
        { class: 'pr-subblock' },
        row('Applies to', kindCtl.el),
        row('Fill colours', fillColors.el, 'Match the item’s own PDF fill colour'),
        row('Stroke colours', strokeColors.el, 'Match the item’s own PDF stroke colour'),
        row('Tolerance', tolerance.el, 'How far a colour may be from the listed ones'),
      ),
    );

    /* --- the rule's own style --- */
    const controls = buildStyleControls(ruleLayerStyle(currentLayerStyle(layerId), rule), patch, {
      census,
      compact: true,
      includeOpacity: true,
    });
    for (const node of controls.els) sec.body.appendChild(node);

    syncers.push((s) => {
      const live = layerRules(s).find((r) => r.id === rule.id);
      if (!live) return;
      if (document.activeElement !== nameField) nameField.value = live.name;
      controls.sync(ruleLayerStyle(s, live));
    });

    sec.el.classList.add('pr-rule-card');
    return sec.el;
  }

  function currentLayerStyle(layerId: string): LayerStyle {
    const project = store.get().project;
    return project ? styleFor(project, layerId) : ({} as LayerStyle);
  }

  /* ------------------------------------------------------------------ */
  /* Style controls (shared by the layer and by every rule card)         */
  /* ------------------------------------------------------------------ */

  interface StyleControls {
    els: HTMLElement[];
    sync(style: LayerStyle): void;
  }

  function buildStyleControls(
    style: LayerStyle,
    patch: (p: DeepPartial<LayerStyle>, continuous?: boolean) => void,
    opts: {
      census?: ColorCensus | null;
      compact?: boolean;
      includeOpacity?: boolean;
      /** Set on a whole-layer card; the Text section needs it to count labels. */
      layerId?: string;
    } = {},
  ): StyleControls {
    const els: HTMLElement[] = [];
    const subSyncers: ((s: LayerStyle) => void)[] = [];
    const compact = opts.compact === true;
    const census = opts.census ?? null;

    if (opts.includeOpacity) {
      const opacity = slider({
        min: 0,
        max: 1,
        step: 0.01,
        value: style.opacity,
        onChange: (v, c) => patch({ opacity: v }, c),
      });
      subSyncers.push((s) => opacity.set(s.opacity));
      els.push(el('div', { class: 'pr-subblock' }, row('Opacity', opacity.el)));
    }

    /* --- fill --- */
    const fillSec = section('Fill', { open: !compact });
    const fillOverride = select(FILL_OVERRIDES, resolveFillOverride(style), (v) =>
      patch({ fillOverride: v }),
    );
    const fillMode = select(
      [
        ['none', 'Source colour'],
        ['color', 'Flat colour'],
        ['texture', 'Texture'],
        ['pattern', 'Hatch pattern'],
      ] as const,
      style.fill.mode,
      (v) =>
        // A hatch carries its own pitch and angle, so switching into it also
        // neutralises the texture knobs — they *multiply* the hatch (see
        // `hatchTiles`), and a leftover 0.35 × from a texture preset would make
        // the pattern come out three times as fine as the numbers on screen.
        patch(v === 'pattern' ? { fill: { mode: v, scale: 1, rotation: 0 } } : { fill: { mode: v } }),
    );
    const fillColor = colorInput(style.fill.color, (v, c) => patch({ fill: { color: v } }, c));
    const fillTexture = importableTextureSelect(style.fill.textureId, (v) =>
      patch({ fill: { textureId: v } }),
    );
    const fillScale = slider({
      min: 0.05,
      max: 8,
      step: 0.05,
      value: style.fill.scale,
      suffix: '×',
      onChange: (v, c) => patch({ fill: { scale: v } }, c),
    });
    const fillRotation = slider({
      min: -180,
      max: 180,
      step: 1,
      value: style.fill.rotation,
      suffix: '°',
      onChange: (v, c) => patch({ fill: { rotation: v } }, c),
    });
    const fillTint = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: style.fill.tint,
      onChange: (v, c) => patch({ fill: { tint: v } }, c),
    });
    const fillTintMode = select(
      TINT_MODES,
      style.fill.tintMode ?? 'palette',
      (v) => patch({ fill: { tintMode: v } }),
    );
    const fillOpacity = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: style.fill.opacity,
      onChange: (v, c) => patch({ fill: { opacity: v } }, c),
    });
    const fillBlend = blendSelect(style.fill.blend, (v) =>
      patch({ fill: { blend: v as BlendMode } }),
    );

    const hatch = hatchControls(resolvePattern(style.fill), (p, c) =>
      patch({ fill: { pattern: p } }, c),
    );

    const colorRow = row(
      'Colour',
      fillColor.el,
      'Flat fill, the tint over a texture, or the hatch ink',
    );
    const textureRow = row('Texture', fillTexture.el);
    const scaleRow = row('Scale', fillScale.el);
    const rotationRow = row('Rotation', fillRotation.el);
    const tintRow = row('Tint', fillTint.el, 'How far the texture is pulled towards Colour');
    const tintModeRow = row(
      'Tint mode',
      fillTintMode.el,
      'Re-tint keeps each texel\u2019s offset from the tile, so tinting towards white lightens; ' +
        'Recolour only swaps hue and saturation',
    );
    // Everything below "Fill shapes" is what greys out when the items in scope
    // have nothing fillable — the override itself has to stay reachable.
    const paintGroup = el(
      'div',
      {},
      row('Mode', fillMode.el),
      colorRow,
      textureRow,
      scaleRow,
      rotationRow,
      tintRow,
      hatch.el,
      tintModeRow,
      row('Opacity', fillOpacity.el),
      row('Blend', fillBlend.el),
    );
    const noFillHint = el('p', {
      class: 'pr-hint',
      text: 'no fillable shapes on this layer — use Fill shapes override',
      style: { color: 'var(--pr-danger)', margin: '2px 0 6px' },
    });
    noFillHint.hidden = true;
    fillSec.body.append(
      row(
        'Fill shapes',
        fillOverride.el,
        'Which stroke-only paths the fill is allowed to close and fill',
      ),
      noFillHint,
      paintGroup,
    );
    subSyncers.push((s) => {
      const override = resolveFillOverride(s);
      fillOverride.set(override);
      fillMode.set(s.fill.mode);
      fillColor.set(s.fill.color);
      fillTexture.set(s.fill.textureId);
      fillScale.set(s.fill.scale);
      fillRotation.set(s.fill.rotation);
      fillTint.set(s.fill.tint);
      fillTintMode.set(s.fill.tintMode ?? 'palette');
      fillOpacity.set(s.fill.opacity);
      fillBlend.set(s.fill.blend);
      const tex = s.fill.mode === 'texture';
      colorRow.hidden = s.fill.mode === 'none';
      textureRow.hidden = !tex;
      scaleRow.hidden = !tex;
      rotationRow.hidden = !tex;
      tintRow.hidden = !tex;
      hatch.el.hidden = s.fill.mode !== 'pattern';
      hatch.sync(resolvePattern(s.fill));
      tintModeRow.hidden = !tex || s.fill.tint <= 0;
      // Nothing on this layer would take a fill, and the override is not
      // opting anything in.
      const inert = census !== null && census.fillableItems === 0 && override === 'source';
      noFillHint.hidden = !inert;
      paintGroup.classList.toggle('is-inert', inert);
      fillSec.setBadge(
        override !== 'source'
          ? `${s.fill.mode === 'none' ? 'source' : s.fill.mode} · ${override}`
          : s.fill.mode === 'none'
            ? null
            : s.fill.mode,
      );
    });
    els.push(fillSec.el);

    /* --- stroke --- */
    const strokeSec = section('Stroke', { open: !compact });
    const strokeOn = checkbox('Draw strokes', style.stroke.enabled, (v) =>
      patch({ stroke: { enabled: v } }),
    );
    // Always write `mode` alongside the colour: with `mode` unset the engine
    // infers it from the colour, and `#000000` infers as "use the PDF's own
    // stroke colours" — so picking pure black here used to silently revert the
    // layer instead of making it black.
    const strokeColor = colorInput(style.stroke.color, (v, c) =>
      patch({ stroke: { color: v, mode: 'color' } }, c),
    );
    const strokeColorMode = select(
      [
        ['source', 'From PDF'],
        ['color', 'Override'],
      ] as const,
      resolveStrokeMode(style.stroke),
      (v) => patch({ stroke: { mode: v } }),
    );
    const strokeSource = checkbox('Use width from PDF', style.stroke.useSourceWidth, (v) =>
      patch({ stroke: { useSourceWidth: v } }),
    );
    const strokeWidth = slider({
      min: 0,
      max: 12,
      step: 0.05,
      value: style.stroke.width,
      suffix: 'pt',
      onChange: (v, c) => patch({ stroke: { width: v } }, c),
    });
    const strokeDash = dashControl(style.stroke.dash, (v) => patch({ stroke: { dash: v } }));
    const strokeOpacity = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: style.stroke.opacity,
      onChange: (v, c) => patch({ stroke: { opacity: v } }, c),
    });
    const strokeBlend = blendSelect(style.stroke.blend, (v) =>
      patch({ stroke: { blend: v as BlendMode } }),
    );
    const widthRow = row('Width', strokeWidth.el);
    // Kept visible in both modes: under "From PDF" this colour is still the
    // fallback for source-stroked items that carry no stroke colour of their own.
    const strokeColorRow = row(
      'Colour',
      strokeColor.el,
      'Override colour, and the fallback when the PDF item has none',
    );
    strokeSec.body.append(
      wideRow(strokeOn.el),
      row('Colour source', strokeColorMode.el, "Keep the PDF's stroke colours, or override them"),
      strokeColorRow,
      wideRow(strokeSource.el),
      widthRow,
      row('Dash', strokeDash.el),
      row('Opacity', strokeOpacity.el),
      row('Blend', strokeBlend.el),
    );
    subSyncers.push((s) => {
      strokeOn.set(s.stroke.enabled);
      strokeColorMode.set(resolveStrokeMode(s.stroke));
      strokeColor.set(s.stroke.color);
      strokeSource.set(s.stroke.useSourceWidth);
      strokeWidth.set(s.stroke.width);
      strokeDash.set(s.stroke.dash);
      strokeOpacity.set(s.stroke.opacity);
      strokeBlend.set(s.stroke.blend);
      widthRow.hidden = s.stroke.useSourceWidth;
      setSectionDisabled(strokeSec.el, !s.stroke.enabled);
      strokeSec.setBadge(s.stroke.enabled ? null : 'hidden');
    });
    els.push(strokeSec.el);

    /* --- text --- */
    // Only on a whole-layer card: the label census is per layer, so showing it
    // inside a sub-rule would quote a count the rule does not own.
    if (opts.layerId !== undefined && !compact) {
      els.push(buildTextSection(opts.layerId, style, patch));
    }

    /* --- effects --- */
    const fxSec = section('Effects', { open: false });
    const feather = slider({
      min: 0,
      max: 24,
      step: 0.1,
      value: style.effects.feather,
      suffix: 'pt',
      onChange: (v, c) => patch({ effects: { feather: v } }, c),
    });
    const grain = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: style.effects.grain,
      onChange: (v, c) => patch({ effects: { grain: v } }, c),
    });
    const grainScale = slider({
      min: 0.25,
      max: 8,
      step: 0.05,
      value: style.effects.grainScale,
      suffix: '×',
      onChange: (v, c) => patch({ effects: { grainScale: v } }, c),
    });
    fxSec.body.append(
      row('Edge feather', feather.el),
      row('Grain', grain.el),
      row('Grain scale', grainScale.el),
    );

    const drop = shadowGroup('Drop shadow', style.effects.dropShadow, (p, c) =>
      patch({ effects: { dropShadow: p } }, c),
    );
    const inner = shadowGroup('Inner shadow', style.effects.innerShadow, (p, c) =>
      patch({ effects: { innerShadow: p } }, c),
    );
    fxSec.body.append(drop.el, inner.el);
    subSyncers.push((s) => {
      feather.set(s.effects.feather);
      grain.set(s.effects.grain);
      grainScale.set(s.effects.grainScale);
      drop.sync(s.effects.dropShadow);
      inner.sync(s.effects.innerShadow);
      const active =
        s.effects.feather > 0 ||
        s.effects.grain > 0 ||
        s.effects.dropShadow.enabled ||
        s.effects.innerShadow.enabled;
      fxSec.setBadge(active ? 'on' : null);
    });
    els.push(fxSec.el);

    /* --- symbols --- */
    const symSec = section('Symbols', { open: false });
    const symMode = select(
      [
        ['none', 'Off'],
        ['trees', 'Trees — replace circles'],
        ['forest', 'Forest — scatter inside polygons'],
      ] as const,
      style.symbols.mode,
      (v) => patch({ symbols: { mode: v } }),
    );
    const spriteSet = importableSpriteSelect(style.symbols.spriteSet, (v) =>
      patch({ symbols: { spriteSet: v } }),
    );
    const symScale = slider({
      min: 0.2,
      max: 3,
      step: 0.01,
      value: style.symbols.scale,
      suffix: '×',
      onChange: (v, c) => patch({ symbols: { scale: v } }, c),
    });
    const scaleJitter = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: style.symbols.scaleJitter,
      onChange: (v, c) => patch({ symbols: { scaleJitter: v } }, c),
    });
    const rotJitter = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: style.symbols.rotationJitter,
      onChange: (v, c) => patch({ symbols: { rotationJitter: v } }, c),
    });
    const posJitter = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: style.symbols.positionJitter,
      onChange: (v, c) => patch({ symbols: { positionJitter: v } }, c),
    });
    const seed = seedInput(style.symbols.seed, (v) => patch({ symbols: { seed: v } }));
    const minR = slider({
      min: 0,
      max: 60,
      step: 0.1,
      value: style.symbols.minRadius,
      suffix: 'pt',
      onChange: (v, c) => patch({ symbols: { minRadius: v } }, c),
    });
    const maxR = slider({
      min: 0,
      max: 200,
      step: 0.5,
      value: style.symbols.maxRadius,
      suffix: 'pt',
      onChange: (v, c) => patch({ symbols: { maxRadius: v } }, c),
    });
    const roundness = slider({
      min: 0.3,
      max: 1,
      step: 0.01,
      value: style.symbols.minCircularity,
      onChange: (v, c) => patch({ symbols: { minCircularity: v } }, c),
    });
    const density = slider({
      min: 0.3,
      max: 3,
      step: 0.01,
      value: style.symbols.density,
      suffix: '×',
      onChange: (v, c) => patch({ symbols: { density: v } }, c),
    });
    const minArea = slider({
      min: 0,
      max: 20000,
      step: 50,
      value: style.symbols.minArea,
      suffix: 'pt²',
      onChange: (v, c) => patch({ symbols: { minArea: v } }, c),
    });
    const floorOpacity = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: style.symbols.floorOpacity,
      onChange: (v, c) => patch({ symbols: { floorOpacity: v } }, c),
    });
    const colorFilter = colorListInput(
      style.symbols.colorFilter,
      (v) => patch({ symbols: { colorFilter: v } }),
      TREE_COLOR_SUGGESTIONS,
    );
    const sun = sunControls(style.symbols.shadow, (p, c) => patch({ symbols: { shadow: p } }, c));
    const symShadow = shadowGroup('Sprite shadow', style.symbols.shadow, (p, c) =>
      patch({ symbols: { shadow: p } }, c),
    );

    // Rows that only mean something in one mode, so they can be hidden in the
    // other rather than sitting there doing nothing.
    const treeOnly = [
      row('Roundness', roundness.el, 'How circular an outline must be to become a tree'),
      row('Only colours', colorFilter.el, 'Restrict replacement to outlines of these colours'),
    ];
    const forestOnly = [
      row('Density', density.el, 'Canopy spacing — above 1× the crowns overlap'),
      row('Min area', minArea.el, 'Ignore polygons smaller than this'),
      row('Floor', floorOpacity.el, 'Shadow-coloured wash under the canopies'),
    ];

    const symBody = el(
      'div',
      { class: 'pr-subblock' },
      row('Sprite set', spriteSet.el),
      ...treeOnly,
      ...forestOnly,
      row('Min radius', minR.el),
      row('Max radius', maxR.el),
      row('Scale', symScale.el),
      row('Size jitter', scaleJitter.el),
      row('Rotation jitter', rotJitter.el),
      row('Position jitter', posJitter.el),
      row('Seed', seed.el),
      row('Sun angle', sun.angleEl),
      row('Shadow length', sun.lengthEl),
      symShadow.el,
    );
    symSec.body.append(row('Mode', symMode.el), symBody);
    subSyncers.push((s) => {
      symMode.set(s.symbols.mode);
      spriteSet.set(s.symbols.spriteSet);
      symScale.set(s.symbols.scale);
      scaleJitter.set(s.symbols.scaleJitter);
      rotJitter.set(s.symbols.rotationJitter);
      posJitter.set(s.symbols.positionJitter);
      seed.set(s.symbols.seed);
      minR.set(s.symbols.minRadius);
      maxR.set(s.symbols.maxRadius);
      roundness.set(s.symbols.minCircularity);
      density.set(s.symbols.density);
      minArea.set(s.symbols.minArea);
      floorOpacity.set(s.symbols.floorOpacity);
      colorFilter.set(s.symbols.colorFilter);
      sun.sync(s.symbols.shadow);
      symShadow.sync(s.symbols.shadow);
      symBody.hidden = s.symbols.mode === 'none';
      for (const r of treeOnly) r.hidden = s.symbols.mode !== 'trees';
      for (const r of forestOnly) r.hidden = s.symbols.mode !== 'forest';
      symSec.setBadge(s.symbols.mode === 'none' ? null : s.symbols.mode);
    });
    els.push(symSec.el);

    return {
      els,
      sync(s) {
        for (const fn of subSyncers) fn(s);
      },
    };
  }

  /**
   * Text — how the layer's labels are redrawn.
   *
   * Labels never come from the PDF's own glyphs (core keeps no font programs),
   * so everything here is a substitution: which system face, how big relative to
   * the authored size, what colour, and whether to lay a halo behind it so the
   * label survives a busy ground texture.
   */
  function buildTextSection(
    layerId: string,
    style: LayerStyle,
    patch: (p: DeepPartial<LayerStyle>, continuous?: boolean) => void,
  ): HTMLElement {
    const doc = store.get().doc;
    let labels = 0;
    if (doc) {
      for (const item of doc.items) if (item.kind === 'text' && item.layerId === layerId) labels++;
    }

    const sec = section('Text', { open: false });
    const visible = checkbox('Show labels', style.text.visible, (v) =>
      patch({ text: { visible: v } }),
    );
    const mode = select(
      [
        ['source', 'From PDF'],
        ['color', 'Override'],
      ] as const,
      style.text.mode,
      (v) => patch({ text: { mode: v } }),
    );
    const color = colorInput(style.text.color, (v, c) =>
      patch({ text: { color: v, mode: 'color' } }, c),
    );
    const opacity = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: style.text.opacity,
      onChange: (v, c) => patch({ text: { opacity: v } }, c),
    });
    const family = select(
      [
        ['sans', 'System sans'],
        ['serif', 'System serif'],
        ['mono', 'System mono'],
      ] as const,
      style.text.fontFamily,
      (v) => patch({ text: { fontFamily: v } }),
    );
    const sizeScale = slider({
      min: 0.25,
      max: 4,
      step: 0.05,
      value: style.text.sizeScale,
      suffix: '×',
      onChange: (v, c) => patch({ text: { sizeScale: v } }, c),
    });
    const haloOn = checkbox('Halo', style.text.halo.enabled, (v) =>
      patch({ text: { halo: { enabled: v } } }),
    );
    const haloColor = colorInput(style.text.halo.color, (v, c) =>
      patch({ text: { halo: { color: v } } }, c),
    );
    const haloWidth = slider({
      min: 0,
      max: 4,
      step: 0.05,
      value: style.text.halo.width,
      suffix: 'pt',
      onChange: (v, c) => patch({ text: { halo: { width: v } } }, c),
    });
    const haloOpacity = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: style.text.halo.opacity,
      onChange: (v, c) => patch({ text: { halo: { opacity: v } } }, c),
    });

    const upright = checkbox('Upright', style.text.upright, (v) => patch({ text: { upright: v } }));

    const colorRow = row('Colour', color.el, 'Override colour for every label on this layer');
    const haloBody = el(
      'div',
      { class: 'pr-subblock' },
      row('Colour', haloColor.el),
      row('Width', haloWidth.el, 'Outline width in page pt — 0.4–0.8 reads well at print sizes'),
      row('Opacity', haloOpacity.el),
    );
    const controls = el(
      'div',
      {},
      row('Colour source', mode.el, "Keep the PDF's text colour, or override it"),
      colorRow,
      row('Opacity', opacity.el),
      row('Font', family.el, 'PDF glyphs are never re-used — labels are redrawn with a system face'),
      row('Size', sizeScale.el, 'Multiplier on the size the PDF authored'),
      wideRow(upright.el),
      el('div', { class: 'pr-shadow' }, wideRow(haloOn.el), haloBody),
    );

    sec.body.append(
      wideRow(visible.el),
      el('p', {
        class: 'pr-hint',
        text: labels === 0 ? 'No labels on this layer.' : `${labels.toLocaleString()} label runs`,
      }),
      controls,
    );

    syncers.push((s) => {
      visible.set(s.text.visible);
      mode.set(s.text.mode);
      color.set(s.text.color);
      opacity.set(s.text.opacity);
      family.set(s.text.fontFamily);
      sizeScale.set(s.text.sizeScale);
      upright.set(s.text.upright);
      haloOn.set(s.text.halo.enabled);
      haloColor.set(s.text.halo.color);
      haloWidth.set(s.text.halo.width);
      haloOpacity.set(s.text.halo.opacity);
      colorRow.hidden = s.text.mode !== 'color';
      haloBody.hidden = !s.text.halo.enabled;
      controls.hidden = !s.text.visible;
      setSectionDisabled(sec.el, !s.text.visible || labels === 0);
      sec.setBadge(!s.text.visible ? 'hidden' : s.text.halo.enabled ? 'halo' : null);
    });

    return sec.el;
  }

  /* ------------------------------------------------------------------ */
  /* Page tab                                                            */
  /* ------------------------------------------------------------------ */

  function buildPage(): void {
    const project = store.get().project;
    if (!project) {
      body.appendChild(el('p', { class: 'pr-empty', text: 'No document loaded.' }));
      return;
    }
    const bg = project.background;

    const bgSec = section('Background');
    const mode = select(
      [
        ['color', 'Flat colour'],
        ['texture', 'Texture'],
      ] as const,
      bg.mode,
      (v) => store.patchBackground({ mode: v }),
    );
    const color = colorInput(bg.color, (v, c) =>
      store.patchBackground({ color: v }, { continuous: c }),
    );
    const texture = importableTextureSelect(bg.textureId, (v) =>
      store.patchBackground({ textureId: v }),
    );
    const scale = slider({
      min: 0.05,
      max: 8,
      step: 0.05,
      value: bg.scale,
      suffix: '×',
      onChange: (v, c) => store.patchBackground({ scale: v }, { continuous: c }),
    });
    const rotation = slider({
      min: -180,
      max: 180,
      step: 1,
      value: bg.rotation,
      suffix: '°',
      onChange: (v, c) => store.patchBackground({ rotation: v }, { continuous: c }),
    });
    const opacity = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: bg.opacity,
      onChange: (v, c) => store.patchBackground({ opacity: v }, { continuous: c }),
    });
    const vignette = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: bg.vignette,
      onChange: (v, c) => store.patchBackground({ vignette: v }, { continuous: c }),
    });
    const grain = slider({
      min: 0,
      max: 1,
      step: 0.01,
      value: bg.grain,
      onChange: (v, c) => store.patchBackground({ grain: v }, { continuous: c }),
    });
    const seed = seedInput(bg.seed, (v) => store.patchBackground({ seed: v }));
    const texRows = [row('Texture', texture.el), row('Scale', scale.el), row('Rotation', rotation.el)];
    bgSec.body.append(
      row('Mode', mode.el),
      row('Colour', color.el),
      ...texRows,
      row('Opacity', opacity.el),
      row('Vignette', vignette.el),
      row('Grain', grain.el),
      row('Seed', seed.el),
    );
    body.appendChild(bgSec.el);

    const postSec = section('Grade');
    const exposure = slider({
      min: -1,
      max: 1,
      step: 0.01,
      value: project.post.exposure,
      onChange: (v, c) => store.patchPost({ exposure: v }, { continuous: c }),
    });
    const contrast = slider({
      min: -1,
      max: 1,
      step: 0.01,
      value: project.post.contrast,
      onChange: (v, c) => store.patchPost({ contrast: v }, { continuous: c }),
    });
    const saturation = slider({
      min: -1,
      max: 1,
      step: 0.01,
      value: project.post.saturation,
      onChange: (v, c) => store.patchPost({ saturation: v }, { continuous: c }),
    });
    const temperature = slider({
      min: -1,
      max: 1,
      step: 0.01,
      value: project.post.temperature,
      onChange: (v, c) => store.patchPost({ temperature: v }, { continuous: c }),
    });
    postSec.body.append(
      row('Exposure', exposure.el),
      row('Contrast', contrast.el),
      row('Saturation', saturation.el),
      row('Temperature', temperature.el),
    );
    body.appendChild(postSec.el);

    pageSyncers.push(() => {
      const p = store.get().project;
      if (!p) return;
      mode.set(p.background.mode);
      color.set(p.background.color);
      texture.set(p.background.textureId);
      scale.set(p.background.scale);
      rotation.set(p.background.rotation);
      opacity.set(p.background.opacity);
      vignette.set(p.background.vignette);
      grain.set(p.background.grain);
      seed.set(p.background.seed);
      exposure.set(p.post.exposure);
      contrast.set(p.post.contrast);
      saturation.set(p.post.saturation);
      temperature.set(p.post.temperature);
      for (const r of texRows) r.hidden = p.background.mode !== 'texture';
    });
    pageSyncers[pageSyncers.length - 1]();

    buildClipSection();

    // Plan scale, north arrow, scale bar and legend. Its own module: the legend
    // row list rebuilds on its own schedule (see `src/ui/pageTab.ts`).
    const panel = createAnnotationPanel(store);
    annotations = panel;
    for (const node of panel.els) body.appendChild(node);
    pageSyncers.push(() => panel.sync());
    panel.sync();
  }

  /**
   * The **Clip** section — cut the render to a site boundary.
   *
   * Lives on the Page tab because it is a property of the sheet, not of a layer:
   * one boundary masks many layers, and the site shadow it casts sits under all
   * of them. The boundary picker lists every OCG in the document — which layer
   * holds the property line is a fact about the drawing, and
   * {@link guessBoundaryLayer} only picks the *default* row.
   */
  function buildClipSection(): void {
    const state = store.get();
    const project = state.project;
    const doc = state.doc;
    if (!project || !doc) return;

    const clipOf = (): ClipStyle => store.get().project?.clip ?? defaultClip();
    const value = clipOf();
    const patch = (p: DeepPartial<ClipStyle>, continuous = false): void =>
      store.patchClip(p, { continuous });

    const sec = section('Clip', { open: value.enabled });

    const layerOptions: (readonly [string, string])[] = doc.layers.map((l) => [
      l.id,
      l.name || '(unnamed)',
    ]);
    if (layerOptions.length === 0) layerOptions.push(['', 'no layers']);
    let chosen = value.layerId ?? guessBoundaryLayer(doc);

    const writeBoundary = (id: string): DeepPartial<ClipStyle> => ({
      // Store the name alongside the id: ids are per-document, and the name is
      // what lets this survive an export/import onto another PDF.
      layerId: id,
      layerName: doc.layerById.get(id)?.name ?? undefined,
    });

    const enabled = checkbox('Clip to boundary', value.enabled, (v) => {
      // Ticking the box has to *do* something. Without a boundary the engine
      // finds no shape and renders the sheet unchanged, so the first tick also
      // commits whichever layer the picker is showing.
      if (v && !clipOf().layerId) patch({ enabled: v, ...writeBoundary(chosen) });
      else patch({ enabled: v });
    });
    const boundary = select(layerOptions, chosen, (v) => {
      chosen = v;
      patch(writeBoundary(v));
    });
    const mode = select(
      [
        ['inside', 'Keep inside'],
        ['outside', 'Keep outside'],
      ] as const,
      value.mode,
      (v) => patch({ mode: v }),
    );
    const feather = slider({
      min: 0,
      max: 40,
      step: 0.5,
      value: value.feather,
      suffix: 'pt',
      onChange: (v, c) => patch({ feather: v }, c),
    });
    const override = select(FILL_OVERRIDES, value.fillOverride ?? 'closed', (v) =>
      patch({ fillOverride: v }),
    );

    const targetsKind = (t: ClipTargets): 'fills' | 'all' | 'custom' =>
      t === 'all' ? 'all' : t === 'fills' ? 'fills' : 'custom';
    let lastList = Array.isArray(value.affectsLayers) ? value.affectsLayers.join(', ') : '';
    const targets = select(
      [
        ['fills', 'Areas only'],
        ['all', 'Every layer'],
        ['custom', 'Named layers…'],
      ] as const,
      targetsKind(value.affectsLayers),
      (v) => {
        if (v === 'custom') patch({ affectsLayers: parseLayerList(lastList) });
        else patch({ affectsLayers: v });
      },
    );
    const listField = el('input', {
      class: 'pr-text',
      attrs: { type: 'text', spellcheck: 'false', placeholder: 'layer names, comma separated' },
    });
    listField.value = lastList;
    on(listField, 'change', () => {
      lastList = listField.value;
      patch({ affectsLayers: parseLayerList(lastList) });
    });

    const shadow = shadowGroup('Site shadow', value.shadow, (p, c) => patch({ shadow: p }, c));

    const boundaryRow = row('Boundary', boundary.el, 'The layer whose closed paths cut the plate');
    const modeRow = row('Keep', mode.el);
    const featherRow = row('Feather', feather.el, 'Soften the cut, in page pt');
    const overrideRow = row(
      'Read paths as',
      override.el,
      'A CAD site boundary is often one stroke-only polyline',
    );
    const targetsRow = row('Applies to', targets.el, 'Areas only leaves linework and labels whole');
    const listRow = row('Layers', listField, 'Name, or name#ruleId for one sub-rule');
    const group = el(
      'div',
      {},
      boundaryRow,
      modeRow,
      featherRow,
      overrideRow,
      targetsRow,
      listRow,
      shadow.el,
    );
    sec.body.append(wideRow(enabled.el), group);
    body.appendChild(sec.el);

    const syncClip = (): void => {
      const v = clipOf();
      enabled.set(v.enabled);
      if (v.layerId) {
        chosen = v.layerId;
        boundary.set(v.layerId);
      }
      mode.set(v.mode);
      feather.set(v.feather);
      override.set(v.fillOverride ?? 'closed');
      const kind = targetsKind(v.affectsLayers);
      targets.set(kind);
      if (Array.isArray(v.affectsLayers)) {
        lastList = v.affectsLayers.join(', ');
        if (document.activeElement !== listField) listField.value = lastList;
      }
      listRow.hidden = kind !== 'custom';
      // `'outside'` keeps everything *around* the site, so there is no plate to
      // lift off the paper and the shadow would only ever be wrong.
      shadow.el.hidden = v.mode === 'outside';
      shadow.sync(v.shadow);
      group.hidden = !v.enabled;
      sec.setBadge(v.enabled ? (v.mode === 'inside' ? 'inside' : 'outside') : null);
    };
    pageSyncers.push(syncClip);
    syncClip();
  }

  /* ------------------------------------------------------------------ */

  function sync(): void {
    const state = store.get();
    if (state.tab !== builtTab || (state.tab === 'layer' && state.selectedLayerId !== builtFor)) {
      rebuild();
      return;
    }
    if (state.tab === 'page') {
      for (const fn of pageSyncers) fn();
      return;
    }
    const { project, selectedLayerId } = state;
    if (!project || !selectedLayerId) return;
    const style = styleFor(project, selectedLayerId);
    // Adding, deleting, reordering or re-matching a rule changes the *shape* of
    // the control tree; a rule's style edits only need a sync.
    if (ruleStructure(style) !== builtRules) {
      rebuild();
      openRuleId = null;
      return;
    }
    for (const fn of syncers) fn(style);
  }

  const off = store.subscribe((_s, event) => {
    if (event === 'document') rebuild();
    else if (event === 'selection' || event === 'project') sync();
  });

  rebuild();

  return {
    el: root,
    rebuild,
    sync,
    destroy() {
      off();
      offPalette();
      disposeTree();
      annotations?.destroy();
      annotations = null;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/**
 * Mark a section as disabled: dimmed *and* out of the keyboard's reach.
 *
 * `is-disabled` only ever dimmed the body, so every slider inside a section
 * that reads as off stayed focusable and editable to no effect. `inert` on the
 * body takes it out of the tab order and out of the accessibility tree; the
 * enable toggle lives in the section head, so it is unaffected.
 */
function setSectionDisabled(sectionEl: HTMLElement, disabled: boolean): void {
  sectionEl.classList.toggle('is-disabled', disabled);
  const body = sectionEl.querySelector<HTMLElement>('.pr-section-body');
  if (body) body.inert = disabled;
}

function miniButton(
  label: string,
  title: string,
  onClick: () => void,
  disabled = false,
): HTMLButtonElement {
  const button = el('button', {
    class: 'pr-mini-btn',
    text: label,
    attrs: { type: 'button', title },
  });
  button.disabled = disabled;
  on(button, 'click', onClick);
  return button;
}

/** Snap a stored tolerance onto the nearest offered option. */
/** Names a CAD operator gives the parcel outline, in the languages this tool sees. */
const BOUNDARY_NAME_HINTS = ['območ', 'obmoc', 'boundary', 'site', 'parcel', 'meja', 'grenz'];

/**
 * A first guess at which layer holds the site boundary.
 *
 * Only a default for the picker — the user can pick any layer. The name hint
 * comes first because CAD files do label the thing; the fallback is the layer
 * with the *fewest* items, which is a surprisingly good proxy: a property line
 * is one polyline (the sample's `območje` is literally a single item) while
 * every other layer is hundreds or tens of thousands.
 */
function guessBoundaryLayer(doc: PlanDocument): string {
  const layers = doc.layers;
  if (layers.length === 0) return '';
  for (const layer of layers) {
    const name = layer.name.toLowerCase();
    if (BOUNDARY_NAME_HINTS.some((hint) => name.includes(hint))) return layer.id;
  }
  let best = layers[0];
  for (const layer of layers) {
    if (layer.itemCount > 0 && (best.itemCount === 0 || layer.itemCount < best.itemCount)) {
      best = layer;
    }
  }
  return best.id;
}

/**
 * The comma-separated "which layers" field.
 *
 * Entries are matched by `clipTargetsPass` against a layer id, a layer name, or
 * `name#ruleId`; commas are the only separator, because CAD layer names contain
 * spaces (`skica hatchi`) and splitting on whitespace would shred them.
 */
function parseLayerList(text: string): string[] {
  return text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function nearestTolerance(value: number | undefined): string {
  const target = value ?? 0.08;
  let best = TOLERANCES[1][0];
  let bestDelta = Infinity;
  for (const [v] of TOLERANCES) {
    const delta = Math.abs(Number(v) - target);
    if (delta < bestDelta) {
      bestDelta = delta;
      best = v;
    }
  }
  return best;
}

/**
 * Per-rule censuses for one layer, resolved the way the renderer does it:
 * first matching rule wins, and everything unclaimed belongs to the base pass.
 *
 * Memoised on `(layerId, rule matches)` because the caller rebuilds the card
 * tree whenever a match changes, and a rebuild would otherwise rescan 44k items.
 */
const splitCensusCache = new WeakMap<PlanDocument, Map<string, Map<string, ColorCensus>>>();

function splitCensus(
  doc: PlanDocument,
  layerId: string,
  rules: readonly LayerRule[],
): Map<string, ColorCensus> {
  const key = `${layerId}|${JSON.stringify(rules.map((r) => [r.id, r.match]))}`;
  let byKey = splitCensusCache.get(doc);
  if (!byKey) {
    byKey = new Map();
    splitCensusCache.set(doc, byKey);
  }
  const cached = byKey.get(key);
  if (cached) return cached;

  const buckets = new Map<string, PlanItem[]>();
  for (const rule of rules) buckets.set(rule.id, []);
  for (const item of doc.items) {
    if (item.layerId !== layerId) continue;
    for (const rule of rules) {
      if (matchesRule(item, rule.match)) {
        buckets.get(rule.id)?.push(item);
        break;
      }
    }
  }
  const out = new Map<string, ColorCensus>();
  for (const [id, items] of buckets) out.set(id, censusOf(items));
  byKey.set(key, out);
  return out;
}

/* Sun vector                                                          */
/* ------------------------------------------------------------------ */

interface SunControls {
  angleEl: HTMLElement;
  lengthEl: HTMLElement;
  sync(value: ShadowStyle): void;
}

/**
 * Compass bearing of the sun, in degrees, for a shadow offset.
 *
 * Page space is y-down, so a bearing of 0° (north / up the page) throws its
 * shadow straight *down* the page. The default presets sit near 315° — sun in
 * the north-west, shadows to the south-east — which is what the sprites are
 * lit for.
 */
function sunAngleOf(v: ShadowStyle): number {
  const a = (Math.atan2(-v.offsetX, v.offsetY) * 180) / Math.PI;
  return (a + 360) % 360;
}

/**
 * "Sun angle" + "Shadow length" over the raw `offsetX` / `offsetY` pair.
 *
 * Nudging a shadow into place with two cartesian sliders is miserable; a
 * bearing and a distance is how anyone actually thinks about a sun vector. The
 * offsets stay the stored truth, and the raw pair is still editable in the
 * shadow group underneath.
 */
function sunControls(
  value: ShadowStyle,
  patch: (p: DeepPartial<ShadowStyle>, continuous: boolean) => void,
): SunControls {
  let angle = sunAngleOf(value);
  let length = Math.hypot(value.offsetX, value.offsetY);

  const write = (continuous: boolean): void => {
    const t = (angle * Math.PI) / 180;
    const round = (n: number): number => Math.round(n * 100) / 100;
    patch({ offsetX: round(-Math.sin(t) * length), offsetY: round(Math.cos(t) * length) }, continuous);
  };

  const angleCtl = slider({
    min: 0,
    max: 359,
    step: 1,
    value: angle,
    suffix: '°',
    onChange: (v, c) => {
      angle = v;
      write(c);
    },
  });
  const lengthCtl = slider({
    min: 0,
    max: 40,
    step: 0.5,
    value: length,
    suffix: 'pt',
    onChange: (v, c) => {
      length = v;
      write(c);
    },
  });

  return {
    angleEl: angleCtl.el,
    lengthEl: lengthCtl.el,
    sync(v) {
      const len = Math.hypot(v.offsetX, v.offsetY);
      // Rounding the offsets on the way out means the bearing that comes back
      // is a fraction of a degree off; snapping the slider to it would fight
      // the drag. Only adopt a genuinely different vector (a preset change, an
      // Offset X edit) — and never re-derive a bearing from a zero-length one.
      if (Math.abs(len - length) > 0.26) length = len;
      if (len > 1e-4) {
        const a = sunAngleOf(v);
        const delta = 180 - Math.abs(Math.abs(a - angle) - 180);
        if (delta > 0.6) angle = a;
      }
      angleCtl.set(angle);
      lengthCtl.set(length);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Hatch pattern sub-group                                             */
/* ------------------------------------------------------------------ */

interface HatchControls {
  el: HTMLElement;
  sync(value: PatternStyle): void;
}

/**
 * The `fill.mode: 'pattern'` controls.
 *
 * Picking a family from the menu drops in that family's whole preset rather than
 * only swapping the `id`: "ANSI31" means 45° lines at a 3.2 pt pitch, and a user
 * who picks it off a menu means the *look*, not one enum value. Everything below
 * then stays editable.
 */
function hatchControls(
  value: PatternStyle,
  patch: (p: DeepPartial<PatternStyle>, continuous: boolean) => void,
): HatchControls {
  const kind = select(
    PATTERN_IDS.map((id) => [id, PATTERN_INFO[id].label] as const),
    value.id,
    (v) => patch(patternPreset(v as HatchPatternId), false),
  );
  const spacing = slider({
    min: 0.5,
    max: 40,
    step: 0.1,
    value: value.spacing,
    suffix: 'pt',
    onChange: (v, c) => patch({ spacing: v }, c),
  });
  const weight = slider({
    min: 0.05,
    max: 6,
    step: 0.05,
    value: value.weight,
    suffix: 'pt',
    onChange: (v, c) => patch({ weight: v }, c),
  });
  const angle = slider({
    min: -180,
    max: 180,
    step: 1,
    value: value.angle,
    suffix: '°',
    onChange: (v, c) => patch({ angle: v }, c),
  });
  const cross = checkbox('Second line set', value.cross, (v) => patch({ cross: v }, false));
  const crossAngle = slider({
    min: 5,
    max: 175,
    step: 1,
    value: value.crossAngle,
    suffix: '°',
    onChange: (v, c) => patch({ crossAngle: v }, c),
  });
  const crossColor = colorInput(value.crossColor ?? value.background ?? '#ffffff', (v, c) =>
    patch({ crossColor: v }, c),
  );
  // `background: null` is the "no wash" state, so the colour has to be
  // remembered outside the model or unticking the box would lose it.
  let lastWash = value.background ?? '#ffffff';
  const washOn = checkbox('Wash behind', value.background !== null, (v) =>
    patch({ background: v ? lastWash : null }, false),
  );
  const washColor = colorInput(lastWash, (v, c) => {
    lastWash = v;
    patch({ background: v }, c);
  });
  const washOpacity = slider({
    min: 0,
    max: 1,
    step: 0.01,
    value: value.backgroundOpacity,
    onChange: (v, c) => patch({ backgroundOpacity: v }, c),
  });

  const spacingRow = row('Spacing', spacing.el, 'Pitch in page pt — fixed on the page, not on screen');
  const weightRow = row('Weight', weight.el, 'Line width, or dot radius');
  const angleRow = row('Angle', angle.el);
  const crossRow = wideRow(cross.el);
  const crossAngleRow = row('Cross angle', crossAngle.el, 'Relative to Angle');
  const crossColorRow = row('Cross ink', crossColor.el);
  const washRows = [row('Wash colour', washColor.el), row('Wash opacity', washOpacity.el)];

  const wrap = el(
    'div',
    { class: 'pr-subblock' },
    row('Pattern', kind.el),
    spacingRow,
    weightRow,
    angleRow,
    crossRow,
    crossAngleRow,
    crossColorRow,
    wideRow(washOn.el),
    ...washRows,
  );

  const apply = (v: PatternStyle): void => {
    // `grid`, `brick`, `crosshatch` and `ansi37` cross by construction; only the
    // two single-family patterns have a second set to switch on.
    const crossable = v.id === 'lines' || v.id === 'ansi31';
    const crossed = crossable ? v.cross : v.id === 'crosshatch' || v.id === 'ansi37';
    crossRow.hidden = !crossable;
    crossAngleRow.hidden = !crossed;
    crossColorRow.hidden = !crossed;
    // A dot lattice has no direction and no second set.
    angleRow.hidden = v.id === 'dots';
    weightRow.hidden = false;
    const wash = v.background !== null;
    for (const r of washRows) r.hidden = !wash;
  };
  apply(value);

  return {
    el: wrap,
    sync(v) {
      if (v.background !== null) lastWash = v.background;
      kind.set(v.id);
      spacing.set(v.spacing);
      weight.set(v.weight);
      angle.set(v.angle);
      cross.set(v.cross);
      crossAngle.set(v.crossAngle);
      crossColor.set(v.crossColor ?? lastWash);
      washOn.set(v.background !== null);
      washColor.set(lastWash);
      washOpacity.set(v.backgroundOpacity);
      apply(v);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Shadow sub-group                                                    */
/* ------------------------------------------------------------------ */

interface ShadowGroup {
  el: HTMLElement;
  sync(value: ShadowStyle): void;
}

function shadowGroup(
  label: string,
  value: ShadowStyle,
  patch: (p: DeepPartial<ShadowStyle>, continuous: boolean) => void,
): ShadowGroup {
  const enabled = checkbox(label, value.enabled, (v) => patch({ enabled: v }, false));
  const blur = slider({
    min: 0,
    max: 60,
    step: 0.5,
    value: value.blur,
    suffix: 'pt',
    onChange: (v, c) => patch({ blur: v }, c),
  });
  const offsetX = slider({
    min: -40,
    max: 40,
    step: 0.5,
    value: value.offsetX,
    suffix: 'pt',
    onChange: (v, c) => patch({ offsetX: v }, c),
  });
  const offsetY = slider({
    min: -40,
    max: 40,
    step: 0.5,
    value: value.offsetY,
    suffix: 'pt',
    onChange: (v, c) => patch({ offsetY: v }, c),
  });
  const color = colorInput(value.color, (v, c) => patch({ color: v }, c));
  const opacity = slider({
    min: 0,
    max: 1,
    step: 0.01,
    value: value.opacity,
    onChange: (v, c) => patch({ opacity: v }, c),
  });

  const controls = el(
    'div',
    { class: 'pr-subblock' },
    row('Blur', blur.el),
    row('Offset X', offsetX.el),
    row('Offset Y', offsetY.el),
    row('Colour', color.el),
    row('Opacity', opacity.el),
  );
  const wrap = el('div', { class: 'pr-shadow' }, wideRow(enabled.el), controls);
  controls.hidden = !value.enabled;

  return {
    el: wrap,
    sync(v) {
      enabled.set(v.enabled);
      blur.set(v.blur);
      offsetX.set(v.offsetX);
      offsetY.set(v.offsetY);
      color.set(v.color);
      opacity.set(v.opacity);
      controls.hidden = !v.enabled;
    },
  };
}
