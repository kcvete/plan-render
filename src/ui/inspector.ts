/**
 * Right panel — the style inspector.
 *
 * Two tabs: **Layer** (the selected layer's `LayerStyle`) and **Page**
 * (`background` + `post`). The control tree is built once per selection and then
 * only *synced* on project changes, so replacing the project underneath (preset
 * applied, JSON imported, undo) never yanks focus out of a slider mid-drag.
 */

import { resolveStrokeMode, styleFor } from '../core/project';
import type {
  BlendMode,
  LayerStyle,
  ShadowStyle,
  SpriteSetId,
  TextureId,
} from '../types';
import {
  blendSelect,
  checkbox,
  colorInput,
  colorListInput,
  dashControl,
  row,
  section,
  segmented,
  select,
  slider,
  seedInput,
  textureSelect,
  wideRow,
} from './controls';
import { clear, el } from './dom';
import type { DeepPartial, Store } from './store';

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

export function createInspector(store: Store): Inspector {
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

  function rebuild(): void {
    const state = store.get();
    clear(body);
    syncers = [];
    pageSyncers = [];
    builtFor = state.selectedLayerId;
    builtTab = state.tab;
    tabs.set(state.tab);

    if (state.tab === 'page') {
      title.textContent = 'Page';
      subtitle.textContent = 'background & grade';
      buildPage();
      return;
    }

    const doc = state.doc;
    const layerId = state.selectedLayerId;
    const layer = doc && layerId ? doc.layerById.get(layerId) : null;
    if (!doc || !layer || !state.project) {
      title.textContent = 'Style';
      subtitle.textContent = '';
      body.appendChild(el('p', { class: 'pr-empty', text: 'Select a layer to style it.' }));
      return;
    }

    title.textContent = layer.name;
    subtitle.textContent = `${layer.itemCount.toLocaleString()} items`;
    buildLayer(layer.id);
    sync();
  }

  /* ------------------------------------------------------------------ */
  /* Layer tab                                                           */
  /* ------------------------------------------------------------------ */

  function buildLayer(layerId: string): void {
    const patch = (p: DeepPartial<LayerStyle>, continuous = false): void =>
      store.patchStyle(layerId, p, { continuous });
    const style = styleFor(store.get().project!, layerId);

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
      el(
        'div',
        { class: 'pr-block' },
        wideRow(visibleCtl.el),
        row('Opacity', opacityCtl.el),
      ),
    );

    /* --- fill --- */
    const fillSec = section('Fill');
    const fillMode = select(
      [
        ['none', 'Source colour'],
        ['color', 'Flat colour'],
        ['texture', 'Texture'],
      ] as const,
      style.fill.mode,
      (v) => patch({ fill: { mode: v } }),
    );
    const fillColor = colorInput(style.fill.color, (v, c) => patch({ fill: { color: v } }, c));
    const fillTexture = textureSelect(style.fill.textureId, (v) =>
      patch({ fill: { textureId: v as TextureId } }),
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

    const colorRow = row('Colour', fillColor.el, 'Flat fill, or the tint applied over a texture');
    const textureRow = row('Texture', fillTexture.el);
    const scaleRow = row('Scale', fillScale.el);
    const rotationRow = row('Rotation', fillRotation.el);
    const tintRow = row('Tint', fillTint.el, 'How far the texture is pulled towards Colour');
    fillSec.body.append(
      row('Mode', fillMode.el),
      colorRow,
      textureRow,
      scaleRow,
      rotationRow,
      tintRow,
      row('Opacity', fillOpacity.el),
      row('Blend', fillBlend.el),
    );
    syncers.push((s) => {
      fillMode.set(s.fill.mode);
      fillColor.set(s.fill.color);
      fillTexture.set(s.fill.textureId);
      fillScale.set(s.fill.scale);
      fillRotation.set(s.fill.rotation);
      fillTint.set(s.fill.tint);
      fillOpacity.set(s.fill.opacity);
      fillBlend.set(s.fill.blend);
      const tex = s.fill.mode === 'texture';
      colorRow.hidden = s.fill.mode === 'none';
      textureRow.hidden = !tex;
      scaleRow.hidden = !tex;
      rotationRow.hidden = !tex;
      tintRow.hidden = !tex;
      fillSec.setBadge(s.fill.mode === 'none' ? null : s.fill.mode);
    });
    body.appendChild(fillSec.el);

    /* --- stroke --- */
    const strokeSec = section('Stroke');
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
    const strokeColorRow = row('Colour', strokeColor.el, 'Override colour, and the fallback when the PDF item has none');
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
    syncers.push((s) => {
      strokeOn.set(s.stroke.enabled);
      strokeColorMode.set(resolveStrokeMode(s.stroke));
      strokeColor.set(s.stroke.color);
      strokeSource.set(s.stroke.useSourceWidth);
      strokeWidth.set(s.stroke.width);
      strokeDash.set(s.stroke.dash);
      strokeOpacity.set(s.stroke.opacity);
      strokeBlend.set(s.stroke.blend);
      widthRow.hidden = s.stroke.useSourceWidth;
      strokeSec.el.classList.toggle('is-disabled', !s.stroke.enabled);
      strokeSec.setBadge(s.stroke.enabled ? null : 'hidden');
    });
    body.appendChild(strokeSec.el);

    /* --- text --- */
    body.appendChild(buildTextSection(layerId, style, patch));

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
    fxSec.body.append(row('Edge feather', feather.el), row('Grain', grain.el), row('Grain scale', grainScale.el));

    const drop = shadowGroup('Drop shadow', style.effects.dropShadow, (p, c) =>
      patch({ effects: { dropShadow: p } }, c),
    );
    const inner = shadowGroup('Inner shadow', style.effects.innerShadow, (p, c) =>
      patch({ effects: { innerShadow: p } }, c),
    );
    fxSec.body.append(drop.el, inner.el);
    syncers.push((s) => {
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
    body.appendChild(fxSec.el);

    /* --- symbols --- */
    const symSec = section('Symbols', { open: false });
    const symMode = select(
      [
        ['none', 'Off'],
        ['trees', 'Replace circles with trees'],
      ] as const,
      style.symbols.mode,
      (v) => patch({ symbols: { mode: v } }),
    );
    const spriteSet = select(SPRITE_SETS, style.symbols.spriteSet, (v) =>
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
    const colorFilter = colorListInput(
      style.symbols.colorFilter,
      (v) => patch({ symbols: { colorFilter: v } }),
      TREE_COLOR_SUGGESTIONS,
    );
    const symShadow = shadowGroup('Sprite shadow', style.symbols.shadow, (p, c) =>
      patch({ symbols: { shadow: p } }, c),
    );

    const symBody = el(
      'div',
      { class: 'pr-subblock' },
      row('Sprite set', spriteSet.el),
      row('Scale', symScale.el),
      row('Size jitter', scaleJitter.el),
      row('Rotation jitter', rotJitter.el),
      row('Position jitter', posJitter.el),
      row('Seed', seed.el),
      row('Min radius', minR.el),
      row('Max radius', maxR.el),
      row('Only colours', colorFilter.el, 'Restrict replacement to circles of these fills'),
      symShadow.el,
    );
    symSec.body.append(row('Mode', symMode.el), symBody);
    syncers.push((s) => {
      symMode.set(s.symbols.mode);
      spriteSet.set(s.symbols.spriteSet);
      symScale.set(s.symbols.scale);
      scaleJitter.set(s.symbols.scaleJitter);
      rotJitter.set(s.symbols.rotationJitter);
      posJitter.set(s.symbols.positionJitter);
      seed.set(s.symbols.seed);
      minR.set(s.symbols.minRadius);
      maxR.set(s.symbols.maxRadius);
      colorFilter.set(s.symbols.colorFilter);
      symShadow.sync(s.symbols.shadow);
      symBody.hidden = s.symbols.mode === 'none';
      symSec.setBadge(s.symbols.mode === 'trees' ? 'trees' : null);
    });
    body.appendChild(symSec.el);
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
      haloOn.set(s.text.halo.enabled);
      haloColor.set(s.text.halo.color);
      haloWidth.set(s.text.halo.width);
      haloOpacity.set(s.text.halo.opacity);
      colorRow.hidden = s.text.mode !== 'color';
      haloBody.hidden = !s.text.halo.enabled;
      controls.hidden = !s.text.visible;
      sec.el.classList.toggle('is-disabled', !s.text.visible || labels === 0);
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
    const texture = textureSelect(bg.textureId, (v) =>
      store.patchBackground({ textureId: v as TextureId }),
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

