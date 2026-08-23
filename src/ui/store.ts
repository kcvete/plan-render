/**
 * Tiny UI store.
 *
 * The panel owns no styling state of its own — it renders a {@link Project} and
 * emits a *new* `Project` whenever the user changes something. This store is the
 * one place that mutation happens, and it does it immutably: every mutator
 * produces a fresh `Project` object (with fresh `styles` / `order` containers)
 * so the integrator can diff by identity.
 *
 * Two notification channels:
 *
 *   `subscribe(fn)`  — synchronous, for the widgets. Fires on every change so
 *                      the inspector and the layer list stay in sync.
 *   `onProject(fn)`  — coalesced, for the expensive consumer (the renderer).
 *                      Continuous edits (dragging a slider) are batched into one
 *                      callback per `commitDelay` ms; discrete edits flush on the
 *                      next microtask-ish tick. `flush()` forces it.
 *   `onCommit(fn)`   — every state the history recorded, undo/redo included.
 *                      This is the autosave hook: it fires for exactly the
 *                      states a user could later come back to.
 *
 * Undo/redo lives here rather than in the panel because this is the only place
 * that produces a new `Project`. Each mutator hands {@link History} both the new
 * value and a *coalescing key* derived from the patch's leaf paths, which is
 * what turns a hundred `input` events from one slider into one undo step. See
 * `src/ui/history.ts` for the grouping rules. View state — pan, zoom, selection,
 * dpi — is intentionally not recorded: `setView` and friends never touch it.
 */

import { defaultClip, mergeStyle, resolveAnnotations, styleFor } from '../core/project';
import type {
  AnnotationSettings,
  BackgroundStyle,
  ClipStyle,
  LayerStyle,
  PlanDocument,
  PostStyle,
  DeepPartial,
  Project,
  TextLabel,
} from '../types';
import {
  coalesceKey,
  History,
  patchLabel,
  type HistoryStatus,
} from './history';

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

/** Screen view of the page: `scale` is CSS px per page pt. */
export interface ViewState {
  scale: number;
  /** CSS-px offset of the page origin inside the viewport element. */
  tx: number;
  ty: number;
}

export type ExportDpi = 72 | 150 | 200;

/**
 * What a press on the canvas does.
 *
 * `'pan'` drags the sheet, and picks up a label that happens to be under the
 * pointer; `'label'` drops a new one where you click. Toggled by the viewport's
 * HUD button and by the `A` key.
 */
export type CanvasTool = 'pan' | 'label';

export interface UiState {
  doc: PlanDocument | null;
  project: Project | null;
  selectedLayerId: string | null;
  /** Which inspector tab is showing. */
  tab: 'layer' | 'page';
  view: ViewState;
  dpi: ExportDpi;
  presetId: string;
  status: string;
  /** Is {@link UiState.status} a failure the user has to see? */
  statusIsError: boolean;
  busy: boolean;
  /** 0..1 while `busy`, or -1 for indeterminate. */
  progress: number;
  /** 1-based page of the open PDF that is currently extracted. */
  pageIndex: number;
  /** Pages in the open PDF. `1` when unknown or single-page. */
  pageCount: number;
  /** Which text label the Page tab is editing, or `null`. */
  selectedLabelId: string | null;
  tool: CanvasTool;
}

/** What changed, so subscribers can skip work they do not need. */
export type StoreEvent =
  | 'document'
  | 'project'
  | 'order'
  | 'selection'
  | 'view'
  | 'status'
  | 'ui'
  /** The undo/redo stack moved or changed shape — repaint the toolbar buttons. */
  | 'history';

export type StoreListener = (state: UiState, event: StoreEvent) => void;

export interface StoreOptions {
  /** ms to coalesce continuous edits into one `onProject` call. Default 90. */
  commitDelay?: number;
  /** Undo entries kept. Default 200. */
  historyLimit?: number;
  /** Idle time that closes a coalescing group. Default 400 ms. */
  historyQuietMs?: number;
}

/** How a `Project`-replacing call should touch the undo stack. */
export type HistoryMode =
  /** Normal: one new undo entry (default). */
  | 'push'
  /** Do not record — used by undo/redo themselves. */
  | 'skip'
  /** Throw the stack away and make this the base state (a document was opened). */
  | 'reset';

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

export class Store {
  private state: UiState;
  private listeners = new Set<StoreListener>();
  private projectSinks = new Set<(project: Project) => void>();
  private commitSinks = new Set<(project: Project) => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending = false;
  private readonly commitDelay: number;
  private readonly historyStack: History<Project>;

  constructor(opts: StoreOptions = {}) {
    this.commitDelay = opts.commitDelay ?? 90;
    this.historyStack = new History<Project>({
      limit: opts.historyLimit,
      quietMs: opts.historyQuietMs,
    });
    this.state = {
      doc: null,
      project: null,
      selectedLayerId: null,
      tab: 'layer',
      view: { scale: 1, tx: 0, ty: 0 },
      dpi: 150,
      presetId: 'moody',
      status: '',
      statusIsError: false,
      busy: false,
      progress: -1,
      pageIndex: 1,
      pageCount: 1,
      selectedLabelId: null,
      tool: 'pan',
    };
  }

  /* --- reads --------------------------------------------------------- */

  get(): Readonly<UiState> {
    return this.state;
  }

  get doc(): PlanDocument | null {
    return this.state.doc;
  }

  get project(): Project | null {
    return this.state.project;
  }

  /** The style of the currently selected layer, or `null` if nothing is selected. */
  selectedStyle(): LayerStyle | null {
    const { project, selectedLayerId } = this.state;
    if (!project || !selectedLayerId) return null;
    return styleFor(project, selectedLayerId);
  }

  /** Layer ids front-to-back — the order the layer list shows them in. */
  displayOrder(): string[] {
    const { doc, project } = this.state;
    if (!doc) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of project?.order ?? []) {
      if (doc.layerById.has(id) && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    for (const l of doc.layers) if (!seen.has(l.id)) out.push(l.id);
    out.reverse(); // top row = painted last = front
    return out;
  }

  /* --- subscriptions ------------------------------------------------- */

  subscribe(fn: StoreListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Coalesced project sink — this is what drives the renderer. */
  onProject(fn: (project: Project) => void): () => void {
    this.projectSinks.add(fn);
    return () => this.projectSinks.delete(fn);
  }

  /**
   * Every project the history accepted — a new edit, or the state an undo/redo
   * landed on. Not coalesced (autosave does its own debouncing) and not fired
   * for view/selection changes, which is precisely the set of states worth
   * writing to disk.
   */
  onCommit(fn: (project: Project) => void): () => void {
    this.commitSinks.add(fn);
    return () => this.commitSinks.delete(fn);
  }

  private notifyCommit(project: Project): void {
    for (const fn of [...this.commitSinks]) fn(project);
  }

  private emit(event: StoreEvent): void {
    for (const fn of [...this.listeners]) fn(this.state, event);
  }

  /** Schedule a coalesced `onProject` notification. */
  private schedule(continuous: boolean): void {
    this.pending = true;
    if (this.timer !== null) {
      if (continuous) return; // already waiting; keep the existing deadline
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => this.flush(), continuous ? this.commitDelay : 0);
  }

  /** Deliver any pending project change immediately. */
  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.pending) return;
    this.pending = false;
    const project = this.state.project;
    if (!project) return;
    for (const fn of [...this.projectSinks]) fn(project);
  }

  /* --- document / project -------------------------------------------- */

  setDocument(doc: PlanDocument | null): void {
    this.state = {
      ...this.state,
      doc,
      selectedLayerId: doc?.layers[0]?.id ?? null,
      // Label ids are per project, and the project is about to be replaced.
      selectedLabelId: null,
      tool: 'pan',
    };
    // Styles are keyed by per-document OCG ids: an undo stack from the previous
    // PDF would restore styles onto ids that no longer exist.
    this.historyStack.clear();
    this.emit('document');
    this.emit('history');
  }

  /**
   * Replace the whole project (preset applied, JSON imported, engine restored).
   * `silent` keeps it from bouncing straight back out to the renderer;
   * `history` says whether this becomes an undo step, the new base state, or
   * nothing at all (undo/redo restoring a value the stack already holds).
   */
  setProject(
    project: Project | null,
    opts: { silent?: boolean; history?: HistoryMode; label?: string } = {},
  ): void {
    this.state = { ...this.state, project };
    if (project && this.state.selectedLayerId === null) {
      this.state.selectedLayerId = this.state.doc?.layers[0]?.id ?? null;
    }
    this.emit('project');
    if (project) this.commit(project, opts.history ?? 'push', { label: opts.label ?? 'replace' });
    if (!opts.silent && project) {
      this.pending = true;
      this.flush();
    }
  }

  /* --- history -------------------------------------------------------- */

  /**
   * Feed one state to the undo stack and, when it stuck, to the commit sinks.
   *
   * A `'merge'` result — the middle of a slider drag — still notifies: the
   * autosave wants the freshest value, it just debounces it away.
   */
  private commit(
    project: Project,
    mode: HistoryMode,
    opts: { key?: string | null; label?: string; coalesce?: boolean } = {},
  ): void {
    if (mode === 'skip') return;
    const before = this.historyStack.status();
    if (mode === 'reset') {
      this.historyStack.reset(project, opts.label ?? 'open');
    } else if (this.historyStack.record(project, opts) === 'skip') {
      return;
    }
    const after = this.historyStack.status();
    if (
      before.canUndo !== after.canUndo ||
      before.canRedo !== after.canRedo ||
      before.undoLabel !== after.undoLabel ||
      before.redoLabel !== after.redoLabel
    ) {
      this.emit('history');
    }
    this.notifyCommit(project);
  }

  /** Undo/redo availability and the labels for the button tooltips. */
  get history(): HistoryStatus {
    return this.historyStack.status();
  }

  /**
   * Make `project` the base state with nothing to undo — a document was just
   * opened, or a saved session restored.
   */
  resetHistory(project: Project | null = this.state.project, label = 'open'): void {
    if (!project) {
      this.historyStack.clear();
    } else {
      this.historyStack.reset(project, label);
    }
    this.emit('history');
  }

  /**
   * A pointer went down: hold the current coalescing group open for as long as
   * the gesture lasts. Without this a drag whose `input` events happen to be
   * spaced by a slow repaint would split into several undo steps — on a 48k-item
   * plan a full-quality frame can easily outlast the 400 ms quiet window.
   */
  beginInteraction(): void {
    this.historyStack.hold(true);
  }

  /**
   * Close the open coalescing group, so the next edit starts a new undo step.
   * The top bar calls this on window `pointerup`; controls that emit a final
   * non-continuous change (every `<input type=range>` does) close it themselves.
   */
  sealHistory(): void {
    this.historyStack.seal();
  }

  canUndo(): boolean {
    return this.historyStack.status().canUndo;
  }

  canRedo(): boolean {
    return this.historyStack.status().canRedo;
  }

  undo(): boolean {
    return this.travel(this.historyStack.undo());
  }

  redo(): boolean {
    return this.travel(this.historyStack.redo());
  }

  /**
   * Install a state the history handed back. It goes straight out to the
   * renderer (no coalescing — the user pressed a key and wants the frame) and
   * to the commit sinks, so the autosave records where the undo landed.
   */
  private travel(project: Project | undefined): boolean {
    if (!project) return false;
    this.state = { ...this.state, project };
    // `'project'` is enough: the layer list re-reads the paint order from it and
    // rebuilds if an undo of a drag-reorder changed it.
    this.emit('project');
    this.emit('history');
    this.pending = true;
    this.flush();
    this.notifyCommit(project);
    return true;
  }

  /**
   * Swap in a new project and record it.
   *
   * The four steps — state swap, `project` event, history commit, render
   * schedule — have to happen in this order and all of them have to happen;
   * a `patchX` that forgot `schedule()` would edit the project and never
   * repaint, which nothing type-checks. Every patch method now computes only
   * its `next` and calls this.
   */
  private applyProject(
    next: Project,
    key: string,
    label: string,
    continuous: boolean,
  ): void {
    this.state = { ...this.state, project: next };
    this.emit('project');
    this.commit(next, 'push', { key, label, coalesce: continuous });
    this.schedule(continuous);
  }

  /** Apply a deep patch to one layer's style. */
  patchStyle(
    layerId: string,
    patch: DeepPartial<LayerStyle>,
    opts: { continuous?: boolean } = {},
  ): void {
    const project = this.state.project;
    if (!project) return;
    const next: Project = {
      ...project,
      styles: { ...project.styles, [layerId]: mergeStyle(styleFor(project, layerId), patch) },
    };
    this.applyProject(
      next,
      // Per layer *and* per control: dragging opacity on one layer then on
      // another is two undo steps, not one merged blur.
      coalesceKey(`style:${layerId}`, patch),
      patchLabel(patch),
      opts.continuous === true,
    );
  }

  patchBackground(
    patch: DeepPartial<BackgroundStyle>,
    opts: { continuous?: boolean } = {},
  ): void {
    const project = this.state.project;
    if (!project) return;
    const next: Project = { ...project, background: mergeStyle(project.background, patch) };
    this.applyProject(
      next,
      coalesceKey('background', patch),
      `background ${patchLabel(patch)}`,
      opts.continuous === true,
    );
  }

  /**
   * Apply a deep patch to the project's clip-to-boundary settings.
   *
   * `Project.clip` is optional — a project that never asked for a clip has no
   * object to merge into — so the first patch lands on `defaultClip()`.
   */
  patchClip(patch: DeepPartial<ClipStyle>, opts: { continuous?: boolean } = {}): void {
    const project = this.state.project;
    if (!project) return;
    const next: Project = { ...project, clip: mergeStyle(project.clip ?? defaultClip(), patch) };
    this.applyProject(
      next,
      coalesceKey('clip', patch),
      `clip ${patchLabel(patch)}`,
      opts.continuous === true,
    );
  }

  /**
   * Apply a deep patch to the project's annotations (north arrow, scale bar,
   * legend).
   *
   * `Project.annotations` is optional and its defaults depend on the page size,
   * so the patch is merged over `resolveAnnotations(project, page)` rather than
   * over whatever half-set the project happens to carry.
   */
  patchAnnotations(
    patch: DeepPartial<AnnotationSettings>,
    opts: { continuous?: boolean } = {},
  ): void {
    const project = this.state.project;
    if (!project) return;
    const base = resolveAnnotations(project, this.state.doc?.pageSize);
    const next: Project = { ...project, annotations: mergeStyle(base, patch) };
    this.applyProject(
      next,
      coalesceKey('annotations', patch),
      patchLabel(patch),
      opts.continuous === true,
    );
  }

  /** Set the plan-scale denominator (`500` for M 1:500). Clears "auto-detected". */
  setScaleDenominator(denominator: number): void {
    const project = this.state.project;
    if (!project || !Number.isFinite(denominator) || denominator <= 0) return;
    if (project.scale?.denominator === denominator && project.scale.detected === false) return;
    const next: Project = { ...project, scale: { denominator, detected: false } };
    this.applyProject(next, 'scale', `scale 1:${denominator}`, false);
  }

  patchPost(patch: DeepPartial<PostStyle>, opts: { continuous?: boolean } = {}): void {
    const project = this.state.project;
    if (!project) return;
    const next: Project = { ...project, post: mergeStyle(project.post, patch) };
    this.applyProject(
      next,
      coalesceKey('post', patch),
      patchLabel(patch),
      opts.continuous === true,
    );
  }

  toggleVisible(layerId: string): void {
    const style = this.state.project ? styleFor(this.state.project, layerId) : null;
    if (!style) return;
    this.patchStyle(layerId, { visible: !style.visible });
  }

  /** `ids` are front-to-back (layer-list order); `project.order` is back-to-front. */
  setDisplayOrder(ids: string[]): void {
    const project = this.state.project;
    if (!project) return;
    const next: Project = { ...project, order: [...ids].reverse() };
    this.state = { ...this.state, project: next };
    this.emit('order');
    this.commit(next, 'push', { key: null, label: 'reorder' });
    this.schedule(false);
  }

  /* --- selection / ui ------------------------------------------------- */

  select(layerId: string | null): void {
    if (this.state.selectedLayerId === layerId) return;
    this.state = { ...this.state, selectedLayerId: layerId, tab: 'layer' };
    this.emit('selection');
  }

  setTab(tab: UiState['tab']): void {
    if (this.state.tab === tab) return;
    this.state = { ...this.state, tab };
    this.emit('selection');
  }

  setView(view: Partial<ViewState>): void {
    this.state = { ...this.state, view: { ...this.state.view, ...view } };
    this.emit('view');
  }

  setDpi(dpi: ExportDpi): void {
    this.state = { ...this.state, dpi };
    this.emit('ui');
  }

  setPresetId(presetId: string): void {
    this.state = { ...this.state, presetId };
    this.emit('ui');
  }

  /**
   * Record which page of a multi-page PDF is open. The integrator sets this
   * right after `setDocument`; the top bar's page picker reads it.
   *
   * View state, not project state: `styles` are per *document* and are carried
   * across a page switch, which is what makes a multi-sheet drawing set styleable
   * once rather than once per sheet.
   */
  setPage(pageIndex: number, pageCount = this.state.pageCount): void {
    const count = Math.max(1, Math.round(pageCount) || 1);
    const index = Math.min(Math.max(1, Math.round(pageIndex) || 1), count);
    if (this.state.pageIndex === index && this.state.pageCount === count) return;
    this.state = { ...this.state, pageIndex: index, pageCount: count };
    this.emit('ui');
  }

  /* --- text labels ---------------------------------------------------- */
  /*
   * Labels are a *list* inside `annotations`, so unlike the deep-merge mutators
   * above these rebuild the array. Everything else is the same shape: a fresh
   * `Project`, one `commit` so undo and the autosave both see it, and
   * `schedule(continuous)` so a drag folds into one render per frame budget and
   * one undo entry.
   */

  /** The project's labels — never `undefined`, so callers can just iterate. */
  labels(): readonly TextLabel[] {
    const project = this.state.project;
    if (!project) return [];
    return resolveAnnotations(project, this.state.doc?.pageSize).labels;
  }

  /** The label the Page tab is editing, or `null`. */
  selectedLabel(): TextLabel | null {
    const id = this.state.selectedLabelId;
    if (!id) return null;
    return this.labels().find((a) => a.id === id) ?? null;
  }

  /** Replace the whole label list in one undoable step. */
  private setLabels(labels: TextLabel[], key: string | null, label: string, continuous = false): void {
    const project = this.state.project;
    if (!project) return;
    const base = resolveAnnotations(project, this.state.doc?.pageSize);
    const next: Project = { ...project, annotations: { ...base, labels } };
    this.state = { ...this.state, project: next };
    this.emit('project');
    this.commit(next, 'push', { key, label, coalesce: continuous });
    this.schedule(continuous);
  }

  /** Append a label. The caller builds it (`createLabel` in core). */
  addLabel(a: TextLabel): void {
    if (!this.state.project) return;
    this.setLabels([...this.labels(), a], null, 'add label');
  }

  /** Patch one label. `continuous` folds a drag into a single undo step. */
  updateLabel(id: string, patch: Partial<TextLabel>, opts: { continuous?: boolean } = {}): void {
    const list = this.labels();
    if (!list.some((a) => a.id === id)) return;
    this.setLabels(
      list.map((a) => (a.id === id ? { ...a, ...patch } : a)),
      // Per label *and* per field, so moving one label then editing another's
      // colour is two undo steps.
      `label:${id}:${Object.keys(patch).sort().join(',')}`,
      `label ${Object.keys(patch)[0] ?? 'edit'}`,
      opts.continuous === true,
    );
  }

  /** Drop a label. Clears the selection when it was the selected one. */
  removeLabel(id: string): void {
    const list = this.labels();
    if (!list.some((a) => a.id === id)) return;
    this.setLabels(
      list.filter((a) => a.id !== id),
      null,
      'delete label',
    );
    if (this.state.selectedLabelId === id) this.selectLabel(null);
  }

  /**
   * Select a label (or `null` to deselect). Selecting one also swings the
   * inspector to the Page tab, which is where its controls live — otherwise
   * clicking a label on the canvas would appear to do nothing.
   */
  selectLabel(id: string | null): void {
    if (this.state.selectedLabelId === id) return;
    this.state = { ...this.state, selectedLabelId: id, tab: id ? 'page' : this.state.tab };
    this.emit('selection');
  }

  /** Switch the canvas tool. View state, so no history entry. */
  setTool(tool: CanvasTool): void {
    if (this.state.tool === tool) return;
    this.state = { ...this.state, tool };
    this.emit('ui');
  }

  setStatus(status: string): void {
    this.state = { ...this.state, status, statusIsError: false };
    this.emit('status');
  }

  /**
   * Report a failure.
   *
   * Same slot as {@link setStatus}, flagged — the top bar then paints it in the
   * danger colour and lets it wrap instead of ellipsing it away in the same
   * grey as "Rendered in 329 ms". Ten export/import catch branches land here,
   * and a truncated `DXF export failed: RangeError: Invalid array length while
   * writing layer skica hatchi` is exactly the message that has to survive.
   */
  setError(status: string): void {
    this.state = { ...this.state, status, statusIsError: true };
    this.emit('status');
  }

  setBusy(busy: boolean, progress = -1): void {
    this.state = { ...this.state, busy, progress };
    this.emit('status');
  }

  destroy(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.listeners.clear();
    this.projectSinks.clear();
    this.commitSinks.clear();
    this.historyStack.clear();
  }
}

export function createStore(opts?: StoreOptions): Store {
  return new Store(opts);
}
