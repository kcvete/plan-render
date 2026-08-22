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
 */

import { mergeStyle, resolveAnnotations, styleFor } from '../core/project';
import type {
  AnnotationSettings,
  BackgroundStyle,
  LayerStyle,
  PlanDocument,
  PostStyle,
  Project,
} from '../types';

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type DeepPartial<T> = T extends (infer U)[]
  ? U[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

/** Screen view of the page: `scale` is CSS px per page pt. */
export interface ViewState {
  scale: number;
  /** CSS-px offset of the page origin inside the viewport element. */
  tx: number;
  ty: number;
}

export type ExportDpi = 72 | 150 | 200;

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
  busy: boolean;
  /** 0..1 while `busy`, or -1 for indeterminate. */
  progress: number;
}

/** What changed, so subscribers can skip work they do not need. */
export type StoreEvent =
  | 'document'
  | 'project'
  | 'order'
  | 'selection'
  | 'view'
  | 'status'
  | 'ui';

export type StoreListener = (state: UiState, event: StoreEvent) => void;

export interface StoreOptions {
  /** ms to coalesce continuous edits into one `onProject` call. Default 90. */
  commitDelay?: number;
}

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

export class Store {
  private state: UiState;
  private listeners = new Set<StoreListener>();
  private projectSinks = new Set<(project: Project) => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending = false;
  private readonly commitDelay: number;

  constructor(opts: StoreOptions = {}) {
    this.commitDelay = opts.commitDelay ?? 90;
    this.state = {
      doc: null,
      project: null,
      selectedLayerId: null,
      tab: 'layer',
      view: { scale: 1, tx: 0, ty: 0 },
      dpi: 150,
      presetId: 'moody',
      status: '',
      busy: false,
      progress: -1,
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
    };
    this.emit('document');
  }

  /**
   * Replace the whole project (preset applied, JSON imported, engine restored).
   * `silent` keeps it from bouncing straight back out to the renderer.
   */
  setProject(project: Project | null, opts: { silent?: boolean } = {}): void {
    this.state = { ...this.state, project };
    if (project && this.state.selectedLayerId === null) {
      this.state.selectedLayerId = this.state.doc?.layers[0]?.id ?? null;
    }
    this.emit('project');
    if (!opts.silent && project) {
      this.pending = true;
      this.flush();
    }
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
    this.state = { ...this.state, project: next };
    this.emit('project');
    this.schedule(opts.continuous === true);
  }

  patchBackground(
    patch: DeepPartial<BackgroundStyle>,
    opts: { continuous?: boolean } = {},
  ): void {
    const project = this.state.project;
    if (!project) return;
    const next: Project = { ...project, background: mergeStyle(project.background, patch) };
    this.state = { ...this.state, project: next };
    this.emit('project');
    this.schedule(opts.continuous === true);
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
    this.state = { ...this.state, project: next };
    this.emit('project');
    this.schedule(opts.continuous === true);
  }

  /** Set the plan-scale denominator (`500` for M 1:500). Clears "auto-detected". */
  setScaleDenominator(denominator: number): void {
    const project = this.state.project;
    if (!project || !Number.isFinite(denominator) || denominator <= 0) return;
    const next: Project = { ...project, scale: { denominator, detected: false } };
    this.state = { ...this.state, project: next };
    this.emit('project');
    this.schedule(false);
  }

  patchPost(patch: DeepPartial<PostStyle>, opts: { continuous?: boolean } = {}): void {
    const project = this.state.project;
    if (!project) return;
    const next: Project = { ...project, post: mergeStyle(project.post, patch) };
    this.state = { ...this.state, project: next };
    this.emit('project');
    this.schedule(opts.continuous === true);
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

  setStatus(status: string): void {
    this.state = { ...this.state, status };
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
  }
}

export function createStore(opts?: StoreOptions): Store {
  return new Store(opts);
}
