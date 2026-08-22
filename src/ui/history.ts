/**
 * Undo / redo — a snapshot stack with coalescing.
 *
 * The store already produces a **fresh, structurally-shared** `Project` on every
 * edit: `patchStyle` rebuilds `styles` but keeps every untouched `LayerStyle`
 * object by reference. That is what makes snapshot history affordable here — an
 * entry is one object header plus one `styles` record, not a deep clone of 11
 * layers of style. Nothing in this file ever clones or mutates a value, so the
 * sharing survives, and so does the renderer's cache keying (see the note at the
 * bottom of this comment).
 *
 * Coalescing. A slider drag emits an `input` event per pixel of travel; each one
 * is a new `Project`. Recording all of them would fill the 200-entry cap with a
 * single drag and make Cmd+Z step back one hundredth of a slider. Instead a run
 * of records that share a {@link RecordOptions.key} — the *identity of the thing
 * being edited*, e.g. `style:L12:fill.opacity` — collapses onto one entry as long
 * as they keep arriving. A group closes when:
 *
 *   - {@link HistoryOptions.quietMs} (default 400 ms) passes with no record, or
 *   - a record arrives with `coalesce: false` — which is exactly what an
 *     `<input type=range>` `change` event (pointer-up) produces, or
 *   - {@link History.seal} is called (the top bar calls it on window `pointerup`), or
 *   - a record arrives under a different key.
 *
 * The quiet window and the pointer are *both* needed, and neither alone would
 * do. Pointer-up is the honest end of a drag, but a value typed into the slider's
 * number field or nudged with the arrow keys never produces one. The timeout is
 * the fallback for those — but on a plan this size a single frame can take
 * longer than 400 ms, and a drag whose events are spaced by a slow repaint must
 * still be *one* undo step. So while a pointer is down ({@link History.hold})
 * the timeout is suspended, and the drag ends when the pointer does.
 *
 * The *first* record of a run pushes a new entry, so undo lands on the value
 * from before the drag started, and every later record of the run overwrites
 * that entry's value in place. Redo entries above the cursor are dropped as soon
 * as a new record lands, the usual linear-history rule.
 *
 * View state (pan / zoom / selection / dpi) is deliberately not represented:
 * it never reaches this class, because the store only records the mutators that
 * change the `Project`.
 *
 * On renderer caches: because entries hold *the same object identities* the
 * store handed out, and because `PlanRenderer` keys its expensive caches on
 * serialized style content (`JSON.stringify(style)`, `rulesKey`) rather than on
 * `Project` identity, an undo that changes one layer re-rasterises that layer
 * only — every other pass hits its cached raster. See `PlanRenderer.renderTileInto`.
 */

/** One point on the timeline. `value` is stored by reference — never cloned. */
export interface HistoryEntry<T> {
  value: T;
  /** Human-readable, for the button tooltips ("Undo opacity"). */
  label: string;
  /** Timestamp of the last write to this entry. */
  at: number;
}

export interface HistoryOptions {
  /** Maximum entries kept. Older ones fall off the bottom. Default 200. */
  limit?: number;
  /** Idle time that closes a coalescing group. Default 400 ms. */
  quietMs?: number;
  /** Clock injection, for tests. Default `Date.now`. */
  now?: () => number;
}

export interface RecordOptions {
  /**
   * Coalescing identity. Records sharing a key merge into one entry while the
   * group is open; `null` never coalesces (a discrete edit — a checkbox, a
   * preset, a reorder).
   */
  key?: string | null;
  /** Short description of the edit, shown on the undo button. */
  label?: string;
  /** True while the user is still dragging. `false` closes the group. */
  coalesce?: boolean;
}

/** Everything a toolbar needs to render undo/redo buttons. */
export interface HistoryStatus {
  canUndo: boolean;
  canRedo: boolean;
  /** Cursor position, `-1` when empty. */
  index: number;
  /** Total entries, including the ones above the cursor. */
  length: number;
  /** Label of the edit Cmd+Z would take back, or `null`. */
  undoLabel: string | null;
  /** Label of the edit Shift+Cmd+Z would put back, or `null`. */
  redoLabel: string | null;
}

export const DEFAULT_HISTORY_LIMIT = 200;
export const DEFAULT_QUIET_MS = 400;

export class History<T> {
  private entries: HistoryEntry<T>[] = [];
  private index = -1;
  /** Key of the group currently accepting merges, or `null` when closed. */
  private groupKey: string | null = null;
  private groupAt = 0;
  /** True between pointer-down and pointer-up: suspends the quiet window. */
  private held = false;
  private readonly limit: number;
  private readonly quietMs: number;
  private readonly now: () => number;

  constructor(opts: HistoryOptions = {}) {
    this.limit = Math.max(1, opts.limit ?? DEFAULT_HISTORY_LIMIT);
    this.quietMs = Math.max(0, opts.quietMs ?? DEFAULT_QUIET_MS);
    this.now = opts.now ?? (() => Date.now());
  }

  /** The value at the cursor, or `undefined` when the history is empty. */
  get current(): T | undefined {
    return this.index >= 0 ? this.entries[this.index]?.value : undefined;
  }

  get size(): number {
    return this.entries.length;
  }

  status(): HistoryStatus {
    return {
      canUndo: this.index > 0,
      canRedo: this.index >= 0 && this.index < this.entries.length - 1,
      index: this.index,
      length: this.entries.length,
      undoLabel: this.index > 0 ? (this.entries[this.index]?.label ?? null) : null,
      redoLabel:
        this.index >= 0 && this.index < this.entries.length - 1
          ? (this.entries[this.index + 1]?.label ?? null)
          : null,
    };
  }

  /**
   * Throw the timeline away and start again from `value` — a new document, or a
   * restored session. The result is a one-entry history with nothing to undo.
   */
  reset(value: T, label = 'open'): void {
    this.entries = [{ value, label, at: this.now() }];
    this.index = 0;
    this.groupKey = null;
    this.groupAt = 0;
    this.held = false;
  }

  clear(): void {
    this.entries = [];
    this.index = -1;
    this.groupKey = null;
    this.groupAt = 0;
    this.held = false;
  }

  /** Close the open coalescing group, so the next record starts a fresh entry. */
  seal(): void {
    this.groupKey = null;
    this.held = false;
  }

  /**
   * Pointer-down / pointer-up. While held, an open group ignores the quiet
   * window: a drag whose events are spread out by a slow repaint is still one
   * gesture and must stay one undo step.
   */
  hold(on: boolean): void {
    this.held = on;
  }

  /**
   * Record a new state.
   *
   * Returns `'push'` when a new entry was created, `'merge'` when it folded into
   * the open group, and `'skip'` when the value is already at the cursor (the
   * store re-announcing the same object, which happens on `setProject` right
   * after a preset apply).
   */
  record(value: T, opts: RecordOptions = {}): 'push' | 'merge' | 'skip' {
    if (this.index >= 0 && this.entries[this.index]?.value === value) return 'skip';
    const at = this.now();
    const key = opts.key ?? null;
    const label = opts.label ?? 'edit';
    const coalesce = opts.coalesce === true;

    const open =
      this.index >= 0 &&
      key !== null &&
      key === this.groupKey &&
      (this.held || at - this.groupAt <= this.quietMs);

    if (open) {
      // Overwrite in place: the whole drag is one undo step. The redo tail was
      // already dropped when this group's first record pushed the entry.
      this.entries[this.index] = { value, label, at };
      this.groupAt = at;
      if (!coalesce) this.groupKey = null; // pointer-up / final value closes it
      return 'merge';
    }

    // A new edit invalidates the redo tail.
    if (this.index < this.entries.length - 1) this.entries.length = this.index + 1;
    this.entries.push({ value, label, at });
    this.index = this.entries.length - 1;
    if (this.entries.length > this.limit) {
      const drop = this.entries.length - this.limit;
      this.entries.splice(0, drop);
      this.index -= drop;
    }
    this.groupKey = coalesce ? key : null;
    this.groupAt = at;
    return 'push';
  }

  /** Step back one entry. `undefined` when there is nothing to undo. */
  undo(): T | undefined {
    if (this.index <= 0) return undefined;
    this.groupKey = null;
    this.index--;
    return this.entries[this.index]?.value;
  }

  /** Step forward one entry. `undefined` when there is nothing to redo. */
  redo(): T | undefined {
    if (this.index < 0 || this.index >= this.entries.length - 1) return undefined;
    this.groupKey = null;
    this.index++;
    return this.entries[this.index]?.value;
  }
}

/**
 * Leaf paths of a deep patch, as a stable coalescing key fragment.
 *
 * `{ fill: { opacity: 0.4 } }` → `fill.opacity`, so dragging *this* slider
 * coalesces and moving to the next one starts a new undo step. Arrays and
 * primitives terminate the walk: a `rules` array is one key, not one per rule.
 */
export function patchPaths(patch: unknown, prefix = ''): string[] {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return [prefix || '*'];
  }
  const out: string[] = [];
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    out.push(...patchPaths(v, prefix ? `${prefix}.${k}` : k));
  }
  return out.length > 0 ? out : [prefix || '*'];
}

/** `style:L12:fill.opacity` — the identity of the control being dragged. */
export function coalesceKey(scope: string, patch: unknown): string {
  return `${scope}:${patchPaths(patch).sort().join(',')}`;
}

/** "opacity" from `fill.opacity`, for the undo button's tooltip. */
export function patchLabel(patch: unknown): string {
  const paths = patchPaths(patch);
  const first = paths[0] ?? '*';
  const leaf = first.split('.').pop() ?? first;
  return leaf.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
}
