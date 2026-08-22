/**
 * Page-tab annotation controls — plan scale, north arrow, scale bar, legend.
 *
 * Lives outside `inspector.ts` because it is a self-contained block with its own
 * rebuild rule: the legend's row list changes shape whenever a layer is hidden
 * or a colour rule is added, which is not something the inspector's
 * "sync, don't rebuild" discipline can express with plain `set()` calls.
 * {@link createAnnotationPanel} therefore owns that one subtree and rebuilds it
 * on its own when the legend's entry keys change; everything else syncs.
 *
 * Positions are page points, which are meaningless to look at — 2 950 pt means
 * nothing to anybody. So every placeable annotation also has a **Place** button
 * that arms the viewport: the next click on the plan drops the annotation
 * there. That listener goes on `.pr-stage` in the *capture* phase, ahead of the
 * viewport's own pan handler, and `Escape` cancels it.
 */

import { LEADER_OFFSET_PT, MAX_LABEL_FONT_PT, MAX_LABEL_HALO_PT, MIN_LABEL_FONT_PT } from '../core/labels';
import {
  legendEntries,
  metresPerPoint,
  planScale,
  resolveAnnotations,
} from '../core/project';
import { formatMetres, legendBox, planScaleBar } from '../engine/annotations';
import type {
  DeepPartial,
  AnnotationSettings,
  LeaderStyle,
  LegendEntry,
  NorthArrowStyle,
  PageSize,
  Project,
  TextLabel,
} from '../types';
import { checkbox, colorInput, row, section, select, slider, wideRow } from './controls';
import { clear, el, on } from './dom';
import type { Store } from './store';

export interface AnnotationPanel {
  /** Sections to append to the Page tab, in order. */
  els: HTMLElement[];
  sync(): void;
  destroy(): void;
}

const NORTH_STYLES: readonly (readonly [NorthArrowStyle, string])[] = [
  ['needle', 'Needle'],
  ['compass', 'Compass rose'],
  ['triangle', 'Dart'],
  ['arrow', 'Arrow'],
  ['star', 'Star'],
];

const DEFAULT_PAGE: PageSize = { width: 3370, height: 2384, rotation: 0 };

/* ------------------------------------------------------------------ */
/* Drag-to-place                                                       */
/* ------------------------------------------------------------------ */

/**
 * Arm the viewport: the next click on the plan reports its page-pt position.
 *
 * Returns a canceller. The handler is registered in the capture phase on
 * `.pr-stage` so it beats `viewport.ts`'s pan handler to the event — otherwise
 * placing an annotation would also drag the page.
 */
function armPlacement(
  store: Store,
  onPlace: (x: number, y: number) => void,
  onEnd: () => void,
): () => void {
  const stage = document.querySelector<HTMLElement>('.pr-stage');
  if (!stage) {
    onEnd();
    return () => undefined;
  }
  stage.classList.add('is-placing');

  const stop = (): void => {
    stage.removeEventListener('pointerdown', down, true);
    window.removeEventListener('keydown', key, true);
    stage.classList.remove('is-placing');
    onEnd();
  };
  function down(ev: PointerEvent): void {
    ev.preventDefault();
    ev.stopPropagation();
    const stageEl = ev.currentTarget as HTMLElement;
    const rect = stageEl.getBoundingClientRect();
    const { scale, tx, ty } = store.get().view;
    if (!(scale > 0)) {
      stop();
      return;
    }
    onPlace((ev.clientX - rect.left - tx) / scale, (ev.clientY - rect.top - ty) / scale);
    stop();
  }
  function key(ev: KeyboardEvent): void {
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    stop();
  }
  stage.addEventListener('pointerdown', down, true);
  window.addEventListener('keydown', key, true);
  return stop;
}

/* ------------------------------------------------------------------ */

export function createAnnotationPanel(store: Store): AnnotationPanel {
  const syncers: (() => void)[] = [];
  let cancelPlacement: (() => void) | null = null;

  const page = (): PageSize => store.get().doc?.pageSize ?? DEFAULT_PAGE;
  const settings = (): AnnotationSettings => {
    const project = store.get().project;
    return project
      ? resolveAnnotations(project, page())
      : resolveAnnotations({ annotations: undefined } as unknown as Project, page());
  };
  const patch = (p: DeepPartial<AnnotationSettings>, continuous = false): void =>
    store.patchAnnotations(p, { continuous });

  /** A "Place on plan" button wired to one annotation's `{x, y}`. */
  function placeButton(
    apply: (x: number, y: number) => void,
    hint: string,
  ): HTMLButtonElement {
    const btn = el('button', {
      class: 'pr-place-btn',
      text: 'Place on plan',
      attrs: { type: 'button', title: `${hint} — click the plan, Esc to cancel` },
    });
    on(btn, 'click', () => {
      if (cancelPlacement) {
        cancelPlacement();
        return;
      }
      btn.classList.add('is-armed');
      btn.textContent = 'Click the plan…';
      cancelPlacement = armPlacement(store, apply, () => {
        cancelPlacement = null;
        btn.classList.remove('is-armed');
        btn.textContent = 'Place on plan';
      });
    });
    return btn;
  }

  /* ---------------- scale ---------------- */

  const scaleSec = section('Plan scale', { open: true });
  const scaleField = el('input', {
    class: 'pr-num pr-scale-num',
    attrs: { type: 'text', inputmode: 'numeric' },
  });
  const scaleNote = el('p', { class: 'pr-hint pr-scale-note' });
  const commitScale = (): void => {
    const parsed = Math.round(Number(scaleField.value.replace(/[^\d.]/g, '')));
    if (Number.isFinite(parsed) && parsed > 0) store.setScaleDenominator(parsed);
    syncScale();
  };
  on(scaleField, 'change', commitScale);
  on(scaleField, 'keydown', (ev) => {
    if (ev.key === 'Enter') {
      commitScale();
      scaleField.blur();
    }
  });
  scaleSec.body.append(
    row(
      'Ratio  1 :',
      scaleField,
      'The drawing scale. A page point is denominator × 25.4/72 mm on the ground.',
    ),
    wideRow(scaleNote),
  );

  function syncScale(): void {
    const project = store.get().project;
    if (!project) return;
    const scale = planScale(project);
    if (document.activeElement !== scaleField) {
      scaleField.value = String(Math.round(scale.denominator));
    }
    const perPt = metresPerPoint(scale);
    const across = page().width * perPt;
    scaleNote.textContent =
      `${scale.detected ? 'Read from the drawing' : 'Not found in the drawing — set it by hand'}` +
      ` · 1 pt = ${perPt.toFixed(3)} m · page is ${formatMetres(across)} m across`;
  }
  syncers.push(syncScale);

  /* ---------------- north arrow ---------------- */

  const northSec = section('North arrow', { open: false });
  const n = settings().north;
  const nEnabled = checkbox('Show north arrow', n.enabled, (v) => patch({ north: { enabled: v } }));
  const nStyle = select(NORTH_STYLES, n.style, (v) => patch({ north: { style: v } }));
  const nSize = slider({
    min: 10,
    max: Math.max(200, page().height * 0.4),
    step: 1,
    value: n.size,
    suffix: 'pt',
    onChange: (v, c) => patch({ north: { size: v } }, c),
  });
  const nRotation = slider({
    min: -180,
    max: 180,
    step: 1,
    value: n.rotation,
    suffix: '°',
    onChange: (v, c) => patch({ north: { rotation: v } }, c),
  });
  const nX = slider({
    min: 0,
    max: page().width,
    step: 1,
    value: n.x,
    suffix: 'pt',
    onChange: (v, c) => patch({ north: { x: v } }, c),
  });
  const nY = slider({
    min: 0,
    max: page().height,
    step: 1,
    value: n.y,
    suffix: 'pt',
    onChange: (v, c) => patch({ north: { y: v } }, c),
  });
  const nColor = colorInput(n.color, (v, c) => patch({ north: { color: v } }, c));
  const nAccent = colorInput(n.accent, (v, c) => patch({ north: { accent: v } }, c));
  const nOpacity = slider({
    min: 0,
    max: 1,
    step: 0.01,
    value: n.opacity,
    onChange: (v, c) => patch({ north: { opacity: v } }, c),
  });
  const nLabel = el('input', {
    class: 'pr-text',
    attrs: { type: 'text', spellcheck: 'false', maxlength: '3', value: n.label },
  });
  on(nLabel, 'change', () => patch({ north: { label: nLabel.value } }));
  northSec.body.append(
    wideRow(nEnabled.el),
    row('Style', nStyle.el),
    row('Size', nSize.el, 'Overall height in page pt'),
    row('Rotation', nRotation.el, 'Clockwise; 0 points up the page'),
    row('X', nX.el),
    row('Y', nY.el),
    wideRow(placeButton((x, y) => patch({ north: { x, y } }), 'North arrow')),
    row('Ink', nColor.el),
    row('Face', nAccent.el, 'The south half / dial face'),
    row('Opacity', nOpacity.el),
    row('Letter', nLabel, 'Drawn above the arrow. Empty hides it.'),
  );
  syncers.push(() => {
    const s = settings().north;
    nEnabled.set(s.enabled);
    nStyle.set(s.style);
    nSize.set(s.size);
    nRotation.set(s.rotation);
    nX.set(s.x);
    nY.set(s.y);
    nColor.set(s.color);
    nAccent.set(s.accent);
    nOpacity.set(s.opacity);
    if (document.activeElement !== nLabel) nLabel.value = s.label;
  });

  /* ---------------- scale bar ---------------- */

  const barSec = section('Scale bar', { open: false });
  const b = settings().scaleBar;
  const bEnabled = checkbox('Show scale bar', b.enabled, (v) =>
    patch({ scaleBar: { enabled: v } }),
  );
  const bLength = slider({
    min: 20,
    max: Math.max(200, page().width * 0.6),
    step: 1,
    value: b.length,
    suffix: 'pt',
    onChange: (v, c) => patch({ scaleBar: { length: v } }, c),
  });
  const bReadout = el('p', { class: 'pr-hint' });
  const bSegments = slider({
    min: 1,
    max: 10,
    step: 1,
    value: b.segments,
    onChange: (v, c) => patch({ scaleBar: { segments: Math.round(v) } }, c),
  });
  const bHeight = slider({
    min: 1,
    max: Math.max(20, page().height * 0.04),
    step: 0.5,
    value: b.height,
    suffix: 'pt',
    onChange: (v, c) => patch({ scaleBar: { height: v } }, c),
  });
  const bX = slider({
    min: 0,
    max: page().width,
    step: 1,
    value: b.x,
    suffix: 'pt',
    onChange: (v, c) => patch({ scaleBar: { x: v } }, c),
  });
  const bY = slider({
    min: 0,
    max: page().height,
    step: 1,
    value: b.y,
    suffix: 'pt',
    onChange: (v, c) => patch({ scaleBar: { y: v } }, c),
  });
  const bColor = colorInput(b.color, (v, c) => patch({ scaleBar: { color: v } }, c));
  const bAlt = colorInput(b.altColor, (v, c) => patch({ scaleBar: { altColor: v } }, c));
  const bFont = slider({
    min: 3,
    max: Math.max(40, page().height * 0.03),
    step: 0.5,
    value: b.fontSize,
    suffix: 'pt',
    onChange: (v, c) => patch({ scaleBar: { fontSize: v } }, c),
  });
  const bOpacity = slider({
    min: 0,
    max: 1,
    step: 0.01,
    value: b.opacity,
    onChange: (v, c) => patch({ scaleBar: { opacity: v } }, c),
  });
  const bRatio = checkbox('Print "M 1:n" above the bar', b.showRatio, (v) =>
    patch({ scaleBar: { showRatio: v } }),
  );
  barSec.body.append(
    wideRow(bEnabled.el),
    row('Length', bLength.el, 'Target length; the bar snaps to a round ground distance'),
    wideRow(bReadout),
    row('Segments', bSegments.el),
    row('Thickness', bHeight.el),
    row('X', bX.el),
    row('Y', bY.el),
    wideRow(placeButton((x, y) => patch({ scaleBar: { x, y } }), 'Scale bar')),
    row('Ink', bColor.el),
    row('Alternate', bAlt.el),
    row('Label size', bFont.el),
    row('Opacity', bOpacity.el),
    wideRow(bRatio.el),
  );
  syncers.push(() => {
    const project = store.get().project;
    const s = settings().scaleBar;
    bEnabled.set(s.enabled);
    bLength.set(s.length);
    bSegments.set(s.segments);
    bHeight.set(s.height);
    bX.set(s.x);
    bY.set(s.y);
    bColor.set(s.color);
    bAlt.set(s.altColor);
    bFont.set(s.fontSize);
    bOpacity.set(s.opacity);
    bRatio.set(s.showRatio);
    if (project) {
      const plan = planScaleBar(s, planScale(project));
      bReadout.textContent =
        `${formatMetres(plan.metres)} m in ${plan.segments} × ${formatMetres(plan.stepMetres)} m` +
        ` · ${plan.lengthPt.toFixed(0)} pt drawn`;
    }
  });

  /* ---------------- legend ---------------- */

  const legendSec = section('Legend', { open: false });
  const l = settings().legend;
  const lEnabled = checkbox('Show legend', l.enabled, (v) => patch({ legend: { enabled: v } }));
  const lTitle = el('input', {
    class: 'pr-text',
    attrs: { type: 'text', spellcheck: 'false', value: l.title },
  });
  on(lTitle, 'change', () => patch({ legend: { title: lTitle.value } }));
  const lColumns = slider({
    min: 1,
    max: 4,
    step: 1,
    value: l.columns,
    onChange: (v, c) => patch({ legend: { columns: Math.round(v) } }, c),
  });
  const lColWidth = slider({
    min: 40,
    max: Math.max(200, page().width * 0.35),
    step: 2,
    value: l.columnWidth,
    suffix: 'pt',
    onChange: (v, c) => patch({ legend: { columnWidth: v } }, c),
  });
  const lRowHeight = slider({
    min: 6,
    max: Math.max(40, page().height * 0.05),
    step: 0.5,
    value: l.rowHeight,
    suffix: 'pt',
    onChange: (v, c) => patch({ legend: { rowHeight: v } }, c),
  });
  const lSwatchW = slider({
    min: 4,
    max: Math.max(40, page().width * 0.03),
    step: 0.5,
    value: l.swatchWidth,
    suffix: 'pt',
    onChange: (v, c) => patch({ legend: { swatchWidth: v } }, c),
  });
  const lSwatchH = slider({
    min: 3,
    max: Math.max(30, page().height * 0.025),
    step: 0.5,
    value: l.swatchHeight,
    suffix: 'pt',
    onChange: (v, c) => patch({ legend: { swatchHeight: v } }, c),
  });
  const lFont = slider({
    min: 3,
    max: Math.max(30, page().height * 0.02),
    step: 0.5,
    value: l.fontSize,
    suffix: 'pt',
    onChange: (v, c) => patch({ legend: { fontSize: v } }, c),
  });
  const lX = slider({
    min: 0,
    max: page().width,
    step: 1,
    value: l.x,
    suffix: 'pt',
    onChange: (v, c) => patch({ legend: { x: v } }, c),
  });
  const lY = slider({
    min: 0,
    max: page().height,
    step: 1,
    value: l.y,
    suffix: 'pt',
    onChange: (v, c) => patch({ legend: { y: v } }, c),
  });
  const lColor = colorInput(l.color, (v, c) => patch({ legend: { color: v } }, c));
  const lOpacity = slider({
    min: 0,
    max: 1,
    step: 0.01,
    value: l.opacity,
    onChange: (v, c) => patch({ legend: { opacity: v } }, c),
  });
  const cardEnabled = checkbox('Background card', l.card.enabled, (v) =>
    patch({ legend: { card: { enabled: v } } }),
  );
  const cardColor = colorInput(l.card.color, (v, c) =>
    patch({ legend: { card: { color: v } } }, c),
  );
  const cardOpacity = slider({
    min: 0,
    max: 1,
    step: 0.01,
    value: l.card.opacity,
    onChange: (v, c) => patch({ legend: { card: { opacity: v } } }, c),
  });
  const cardPadding = slider({
    min: 0,
    max: 60,
    step: 1,
    value: l.card.padding,
    suffix: 'pt',
    onChange: (v, c) => patch({ legend: { card: { padding: v } } }, c),
  });
  const cardRadius = slider({
    min: 0,
    max: 40,
    step: 1,
    value: l.card.radius,
    suffix: 'pt',
    onChange: (v, c) => patch({ legend: { card: { radius: v } } }, c),
  });
  const cardBorder = colorInput(l.card.borderColor, (v, c) =>
    patch({ legend: { card: { borderColor: v } } }, c),
  );
  const cardBorderWidth = slider({
    min: 0,
    max: 6,
    step: 0.1,
    value: l.card.borderWidth,
    suffix: 'pt',
    onChange: (v, c) => patch({ legend: { card: { borderWidth: v } } }, c),
  });

  const rowsBox = el('div', { class: 'pr-legend-rows' });
  const legendNote = el('p', { class: 'pr-hint' });

  legendSec.body.append(
    wideRow(lEnabled.el),
    row('Title', lTitle, 'Empty hides the heading'),
    row('Columns', lColumns.el),
    row('Column width', lColWidth.el),
    row('Row height', lRowHeight.el),
    row('Swatch W', lSwatchW.el),
    row('Swatch H', lSwatchH.el),
    row('Font size', lFont.el),
    row('X', lX.el),
    row('Y', lY.el),
    wideRow(placeButton((x, y) => patch({ legend: { x, y } }), 'Legend')),
    row('Text', lColor.el),
    row('Opacity', lOpacity.el),
    wideRow(cardEnabled.el),
    row('Card', cardColor.el),
    row('Card opacity', cardOpacity.el),
    row('Padding', cardPadding.el),
    row('Corner', cardRadius.el),
    row('Border', cardBorder.el),
    row('Border width', cardBorderWidth.el),
    wideRow(legendNote),
    wideRow(rowsBox),
  );

  /**
   * The per-row list. Rebuilt only when the *set* of rows changes — editing a
   * label must not yank focus out of the field being typed in.
   */
  let builtRowKeys = '';

  function allEntries(): LegendEntry[] {
    const { doc, project } = store.get();
    if (!doc || !project) return [];
    // The stored `hidden` list is what `legendEntries` filters by, and this list
    // has to show the hidden rows too — so ask for the unfiltered set.
    const unfiltered: Project = {
      ...project,
      annotations: {
        ...resolveAnnotations(project, doc.pageSize),
        legend: { ...resolveAnnotations(project, doc.pageSize).legend, hidden: [] },
      },
    };
    return legendEntries(doc, unfiltered);
  }

  function buildRows(): void {
    const entries = allEntries();
    const keys = entries.map((e) => e.key).join('\u0000');
    if (keys === builtRowKeys) return;
    builtRowKeys = keys;
    clear(rowsBox);
    if (entries.length === 0) {
      rowsBox.appendChild(
        el('p', { class: 'pr-empty', text: 'No visible layer paints anything yet.' }),
      );
      return;
    }
    for (const entry of entries) {
      const hidden = new Set(settings().legend.hidden);
      const toggle = el('input', { class: 'pr-check', attrs: { type: 'checkbox' } });
      toggle.checked = !hidden.has(entry.key);
      on(toggle, 'change', () => {
        const list = new Set(settings().legend.hidden);
        if (toggle.checked) list.delete(entry.key);
        else list.add(entry.key);
        patch({ legend: { hidden: [...list] } });
      });
      const field = el('input', {
        class: 'pr-text pr-legend-label',
        attrs: { type: 'text', spellcheck: 'false', placeholder: entry.name },
      });
      const override = settings().legend.labels[entry.key];
      field.value = override ?? '';
      on(field, 'change', () => {
        const labels = { ...settings().legend.labels };
        const value = field.value.trim();
        if (value === '' || value === entry.name) delete labels[entry.key];
        else labels[entry.key] = value;
        patch({ legend: { labels } });
      });
      rowsBox.appendChild(
        el(
          'div',
          { class: 'pr-legend-row', title: entry.key },
          el('label', { class: 'pr-checkwrap' }, toggle),
          el('span', { class: 'pr-legend-name', text: entry.name }),
          field,
        ),
      );
    }
  }

  syncers.push(() => {
    const s = settings().legend;
    lEnabled.set(s.enabled);
    if (document.activeElement !== lTitle) lTitle.value = s.title;
    lColumns.set(s.columns);
    lColWidth.set(s.columnWidth);
    lRowHeight.set(s.rowHeight);
    lSwatchW.set(s.swatchWidth);
    lSwatchH.set(s.swatchHeight);
    lFont.set(s.fontSize);
    lX.set(s.x);
    lY.set(s.y);
    lColor.set(s.color);
    lOpacity.set(s.opacity);
    cardEnabled.set(s.card.enabled);
    cardColor.set(s.card.color);
    cardOpacity.set(s.card.opacity);
    cardPadding.set(s.card.padding);
    cardRadius.set(s.card.radius);
    cardBorder.set(s.card.borderColor);
    cardBorderWidth.set(s.card.borderWidth);
    buildRows();
    const { doc, project } = store.get();
    if (doc && project) {
      const shown = legendEntries(doc, project);
      const box = legendBox(s, shown.length);
      legendNote.textContent =
        `${shown.length} row${shown.length === 1 ? '' : 's'} · card ` +
        `${box.w.toFixed(0)} × ${box.h.toFixed(0)} pt`;
    }
  });


  /* ---------------- text labels ---------------- */
  /*
   * The list is the control: a label is placed on the *canvas* (the `A` tool),
   * so this block edits whichever one is selected rather than offering a
   * "position" pair of sliders nobody would use. `buildLabelList` is the one
   * subtree that rebuilds on its own — adding or deleting a label changes its
   * shape, which the "sync, don't rebuild" discipline cannot express.
   */

  const labelSec = section('Text labels', { open: false });
  const labelList = el('div', { class: 'pr-label-list' });
  const labelEmpty = el('p', {
    class: 'pr-hint',
    text: 'Press A (or the Label button on the plan) and click where the label goes.',
  });
  const labelEditor = el('div', { class: 'pr-label-editor' });
  labelEditor.hidden = true;

  const labels = (): readonly TextLabel[] => settings().labels;
  /** Rewrite one field of the selected label. */
  const patchLabel = (patch: Partial<TextLabel>, continuous = false): void => {
    const id = store.get().selectedLabelId;
    if (id) store.updateLabel(id, patch, { continuous });
  };

  const labelText = el('input', {
    class: 'pr-text',
    attrs: { type: 'text', spellcheck: 'false', placeholder: 'Label' },
  });
  on(labelText, 'input', () => patchLabel({ text: labelText.value }, true));
  on(labelText, 'change', () => patchLabel({ text: labelText.value }));

  const labelSize = slider({
    min: MIN_LABEL_FONT_PT,
    max: MAX_LABEL_FONT_PT,
    step: 0.5,
    value: 14,
    suffix: 'pt',
    onChange: (v, c) => patchLabel({ fontSize: v }, c),
  });
  const labelColor = colorInput('#2f3630', (v, c) => patchLabel({ color: v }, c));
  const labelBold = checkbox('Bold', false, (v) => patchLabel({ bold: v }));
  const labelAlign = select(
    [
      ['left', 'Left'],
      ['center', 'Centre'],
      ['right', 'Right'],
    ] as const,
    'left',
    (v) => patchLabel({ align: v }),
  );
  const labelHalo = slider({
    min: 0,
    max: MAX_LABEL_HALO_PT,
    step: 0.1,
    value: 0,
    suffix: 'pt',
    onChange: (v, c) => patchLabel({ halo: v }, c),
  });
  const labelOpacity = slider({
    min: 0,
    max: 1,
    step: 0.01,
    value: 1,
    onChange: (v, c) => patchLabel({ opacity: v }, c),
  });
  const labelLeader = checkbox('Leader line', false, (v) => {
    const current = store.selectedLabel();
    if (!current) return;
    patchLabel({
      leader: v
        ? { x: current.x + LEADER_OFFSET_PT, y: current.y + LEADER_OFFSET_PT }
        : null,
    });
  });
  const labelLeaderStyle = select(
    [
      ['arrow', 'Arrow'],
      ['line', 'Plain line'],
      ['dot', 'Dot'],
    ] as const satisfies readonly (readonly [LeaderStyle, string])[],
    'arrow',
    (v) => patchLabel({ leaderStyle: v }),
  );
  const labelDelete = el('button', {
    class: 'pr-btn pr-btn-danger',
    text: 'Delete label',
    attrs: { type: 'button' },
  });
  on(labelDelete, 'click', () => {
    const id = store.get().selectedLabelId;
    if (id) store.removeLabel(id);
  });

  labelEditor.append(
    row('Text', labelText),
    row('Size', labelSize.el),
    row('Colour', labelColor.el),
    row('Weight', labelBold.el),
    row('Anchor', labelAlign.el, 'Which end of the run the placed point is.'),
    row('Halo', labelHalo.el, 'Paper-coloured outline, so the label survives a busy ground.'),
    row('Opacity', labelOpacity.el),
    row('Leader', labelLeader.el, 'Drag its head on the plan to aim it.'),
    row('Leader end', labelLeaderStyle.el),
    wideRow(labelDelete),
  );
  labelSec.body.append(wideRow(labelEmpty), wideRow(labelList), labelEditor);

  /** One clickable row per label — the selection this block edits. */
  function buildLabelList(): void {
    clear(labelList);
    const list = labels();
    const selected = store.get().selectedLabelId;
    labelEmpty.hidden = list.length > 0;
    for (const a of list) {
      const rowEl = el(
        'div',
        { class: 'pr-label-row', title: `${a.x.toFixed(0)}, ${a.y.toFixed(0)} pt` },
        el('span', { class: 'pr-label-row-text', text: a.text || '(empty)' }),
        el('span', { class: 'pr-hint', text: `${a.fontSize.toFixed(0)} pt` }),
      );
      rowEl.classList.toggle('is-selected', a.id === selected);
      on(rowEl, 'click', () => store.selectLabel(a.id));
      labelList.appendChild(rowEl);
    }
  }

  /** What the list was built for, so a pure move does not rebuild it. */
  let builtLabelKey = '';
  /** Previous selection, so the section opens on a *change* and not on every sync. */
  let lastSelectedLabel: string | null = null;

  syncers.push(() => {
    const list = labels();
    const selected = store.get().selectedLabelId;
    if (selected && selected !== lastSelectedLabel) {
      // Placing or clicking a label has to reveal its controls — otherwise the
      // canvas gesture appears to do nothing. Only on a change, so a user who
      // collapses the section can keep it collapsed.
      labelSec.setOpen(true);
    }
    lastSelectedLabel = selected;
    const key = `${list.map((a) => `${a.id}:${a.text}:${a.fontSize}`).join('|')}#${selected ?? ''}`;
    if (key !== builtLabelKey) {
      builtLabelKey = key;
      buildLabelList();
    }
    const current = list.find((a) => a.id === selected) ?? null;
    labelEditor.hidden = current === null;
    labelSec.setBadge(list.length > 0 ? String(list.length) : null);
    if (!current) return;
    if (document.activeElement !== labelText) labelText.value = current.text;
    labelSize.set(current.fontSize);
    labelColor.set(current.color);
    labelBold.set(current.bold);
    labelAlign.set(current.align);
    labelHalo.set(current.halo);
    labelOpacity.set(current.opacity);
    labelLeader.set(current.leader !== null);
    labelLeaderStyle.el.hidden = current.leader === null;
  });

  return {
    els: [scaleSec.el, northSec.el, barSec.el, legendSec.el, labelSec.el],
    sync() {
      for (const fn of syncers) fn();
    },
    destroy() {
      cancelPlacement?.();
      cancelPlacement = null;
    },
  };
}
