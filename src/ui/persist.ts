/**
 * Autosave — IndexedDB session storage, plus the empty-state "start" panel.
 *
 * What is persisted, and why it is keyed the way it is
 * ----------------------------------------------------
 * A `Project` is meaningless without the PDF it styles: `styles` and `order` are
 * keyed by pdf.js OCG object ids, which only exist inside one loaded document.
 * So a session is *both* halves — the PDF bytes and the project JSON — and the
 * key is a SHA-256 of the PDF bytes. Content addressing is what makes "reopening
 * a known PDF restores its last project automatically" work no matter what the
 * file was renamed to or which folder it was dragged from.
 *
 * Three object stores, split by size so the cheap reads stay cheap:
 *
 *   `pdfs`      hash -> the raw bytes.        Megabytes. Read only on resume.
 *   `sessions`  hash -> project JSON + name + thumbnail + timestamps.
 *               Kilobytes; this is what the Recent list enumerates.
 *   `meta`      'last' -> hash of the most recently touched session.
 *
 * Writes are debounced ({@link SAVE_DEBOUNCE_MS}, 1 s) and pull their payload
 * from a thunk at flush time rather than at schedule time, so a slider drag that
 * commits fifty projects in a second writes the *last* one, once, and renders a
 * thumbnail from the canvas as it stands then rather than mid-drag.
 *
 * Everything degrades quietly. Private-mode Safari, a browser with storage
 * disabled, or a full quota all end up as `available === false` (or a rejected
 * write that is swallowed and logged); the app keeps working, it just forgets.
 */

import { el, on } from './dom';

/* ------------------------------------------------------------------ */
/* Schema                                                              */
/* ------------------------------------------------------------------ */

const DB_NAME = 'plan-render';
const DB_VERSION = 1;
const STORE_SESSIONS = 'sessions';
const STORE_PDFS = 'pdfs';
const STORE_META = 'meta';
const LAST_KEY = 'last';

/** How long a burst of commits is allowed to keep pushing the write out. */
export const SAVE_DEBOUNCE_MS = 1000;
/** Sessions kept. Older ones (and their PDFs) are pruned on every save. */
export const MAX_SESSIONS = 8;

/** The light half of a session — everything the Recent list needs. */
export interface SessionRecord {
  /** SHA-256 (hex) of the PDF bytes. Primary key of all three stores. */
  hash: string;
  /** File name it was last opened under. */
  name: string;
  /** Size of the PDF in bytes. */
  size: number;
  /** Epoch ms of the last save. */
  savedAt: number;
  /** Serialized `Project` (see `core/project.ts` `serializeProject`). */
  project: string;
  /** `data:` URL of a downscaled last render, or `null` before the first frame. */
  thumb: string | null;
  /** Page size in pt, for the Recent card's caption. */
  pageSize: { width: number; height: number } | null;
}

/** What a debounced save asks the app for, at the moment it writes. */
export interface SavePayload {
  project: string;
  thumb: string | null;
  pageSize?: { width: number; height: number } | null;
  name?: string;
}

/* ------------------------------------------------------------------ */
/* Hashing                                                             */
/* ------------------------------------------------------------------ */

/**
 * Content hash of a PDF. `crypto.subtle` in a secure context (localhost counts),
 * otherwise a 128-bit FNV-1a fold — weaker, but this is a cache key, not a
 * signature, and a same-origin IndexedDB is not an adversary.
 */
export async function hashBytes(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<string> {
  const view: Uint8Array<ArrayBuffer> =
    bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      const digest = await subtle.digest('SHA-256', view);
      return [...new Uint8Array(digest)]
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } catch {
      /* fall through to the pure-JS hash */
    }
  }
  return fnv1a128(view);
}

function fnv1a128(bytes: Uint8Array): string {
  // Four interleaved 32-bit FNV-1a lanes — enough spread for a cache key and
  // no BigInt cost on a 30 MB buffer.
  const h = new Uint32Array([0x811c9dc5, 0x01000193, 0xdeadbeef, 0x9e3779b9]);
  for (let i = 0; i < bytes.length; i++) {
    const lane = i & 3;
    h[lane] = Math.imul((h[lane] as number) ^ (bytes[i] as number), 0x01000193) >>> 0;
  }
  return (
    [...h].map((v) => v.toString(16).padStart(8, '0')).join('') +
    bytes.length.toString(16).padStart(8, '0')
  );
}

/* ------------------------------------------------------------------ */
/* IndexedDB plumbing                                                  */
/* ------------------------------------------------------------------ */

function requestAsPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });
}

function openDb(): Promise<IDBDatabase> {
  const idb = globalThis.indexedDB;
  if (!idb) return Promise.reject(new Error('IndexedDB unavailable'));
  return new Promise((resolve, reject) => {
    const req = idb.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
        db.createObjectStore(STORE_SESSIONS, { keyPath: 'hash' });
      }
      if (!db.objectStoreNames.contains(STORE_PDFS)) {
        db.createObjectStore(STORE_PDFS, { keyPath: 'hash' });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
    req.onblocked = () => reject(new Error('IndexedDB open blocked'));
  });
}

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

export interface Persistence {
  /** False when the browser refuses storage — every method then no-ops. */
  readonly available: Promise<boolean>;
  /** Remember the PDF bytes for `hash`. Idempotent; skips a rewrite. */
  rememberDocument(hash: string, name: string, bytes: ArrayBuffer): Promise<void>;
  /** Debounced project + thumbnail write. `payload` is called at flush time. */
  scheduleSave(hash: string, payload: () => SavePayload | null): void;
  /** Write anything pending right now. */
  flush(): Promise<void>;
  /** Project JSON last saved for `hash`, or `null`. */
  loadProject(hash: string): Promise<string | null>;
  /** The full record, sans PDF bytes. */
  loadSession(hash: string): Promise<SessionRecord | null>;
  /** PDF bytes for `hash`, or `null` if they were pruned. */
  loadPdf(hash: string): Promise<ArrayBuffer | null>;
  /** Recent sessions, newest first. */
  listRecent(limit?: number): Promise<SessionRecord[]>;
  /** Hash of the session that was open when the tab last closed. */
  lastHash(): Promise<string | null>;
  /** Forget everything — every session, every PDF, the last-open pointer. */
  clearAll(): Promise<void>;
  /** Forget one session. */
  remove(hash: string): Promise<void>;
  destroy(): void;
}

export interface PersistenceOptions {
  debounceMs?: number;
  maxSessions?: number;
  /** Turn storage off entirely (`?fresh=1`, tests). */
  disabled?: boolean;
}

export function createPersistence(opts: PersistenceOptions = {}): Persistence {
  const debounceMs = opts.debounceMs ?? SAVE_DEBOUNCE_MS;
  const maxSessions = opts.maxSessions ?? MAX_SESSIONS;
  let db: Promise<IDBDatabase> | null = null;
  let ok: Promise<boolean> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: { hash: string; payload: () => SavePayload | null } | null = null;
  let inFlight: Promise<void> = Promise.resolve();
  let destroyed = false;

  function handle(): Promise<IDBDatabase> {
    if (opts.disabled || destroyed) return Promise.reject(new Error('persistence disabled'));
    db ??= openDb();
    return db;
  }

  const available = (ok ??= handle().then(
    () => true,
    (err: unknown) => {
      console.warn('plan-render: session storage unavailable', err);
      return false;
    },
  ));

  /** Run `fn` inside a transaction, swallowing (and logging) any failure. */
  async function write<T>(
    stores: string[],
    fn: (tx: IDBTransaction) => Promise<T> | T,
  ): Promise<T | null> {
    if (!(await available)) return null;
    try {
      const handleDb = await handle();
      const tx = handleDb.transaction(stores, 'readwrite');
      const result = await fn(tx);
      await txDone(tx);
      return result;
    } catch (err) {
      console.warn('plan-render: autosave failed', err);
      return null;
    }
  }

  async function read<T>(store: string, fn: (s: IDBObjectStore) => Promise<T>): Promise<T | null> {
    if (!(await available)) return null;
    try {
      const handleDb = await handle();
      const tx = handleDb.transaction([store], 'readonly');
      return await fn(tx.objectStore(store));
    } catch (err) {
      console.warn('plan-render: session read failed', err);
      return null;
    }
  }

  async function doSave(hash: string, payload: SavePayload): Promise<void> {
    await write([STORE_SESSIONS, STORE_META], async (tx) => {
      const sessions = tx.objectStore(STORE_SESSIONS);
      const existing = (await requestAsPromise(sessions.get(hash))) as SessionRecord | undefined;
      const record: SessionRecord = {
        hash,
        name: payload.name ?? existing?.name ?? 'document.pdf',
        size: existing?.size ?? 0,
        savedAt: Date.now(),
        project: payload.project,
        // Keep the previous thumbnail rather than blanking it when the canvas
        // is not paintable yet (first commit lands before the first frame).
        thumb: payload.thumb ?? existing?.thumb ?? null,
        pageSize: payload.pageSize ?? existing?.pageSize ?? null,
      };
      sessions.put(record);
      tx.objectStore(STORE_META).put({ key: LAST_KEY, hash });
    });
    await prune();
  }

  /** Drop everything past `maxSessions`, PDF bytes included. */
  async function prune(): Promise<void> {
    const all = await listRecent(Number.POSITIVE_INFINITY);
    if (all.length <= maxSessions) return;
    const stale = all.slice(maxSessions);
    await write([STORE_SESSIONS, STORE_PDFS], (tx) => {
      for (const r of stale) {
        tx.objectStore(STORE_SESSIONS).delete(r.hash);
        tx.objectStore(STORE_PDFS).delete(r.hash);
      }
    });
  }

  async function listRecent(limit = MAX_SESSIONS): Promise<SessionRecord[]> {
    const all = await read(STORE_SESSIONS, (s) =>
      requestAsPromise(s.getAll() as IDBRequest<SessionRecord[]>),
    );
    if (!all) return [];
    return all
      .filter((r): r is SessionRecord => Boolean(r?.hash))
      .sort((a, b) => b.savedAt - a.savedAt)
      .slice(0, Number.isFinite(limit) ? limit : all.length);
  }

  async function loadSession(hash: string): Promise<SessionRecord | null> {
    const record = await read(STORE_SESSIONS, (s) =>
      requestAsPromise(s.get(hash) as IDBRequest<SessionRecord | undefined>),
    );
    return record ?? null;
  }

  function fire(): void {
    timer = null;
    const job = pending;
    pending = null;
    if (!job) return;
    const payload = job.payload();
    if (!payload) return;
    inFlight = inFlight.then(() => doSave(job.hash, payload));
  }

  return {
    available,

    async rememberDocument(hash, name, bytes) {
      await write([STORE_PDFS, STORE_SESSIONS, STORE_META], async (tx) => {
        const pdfs = tx.objectStore(STORE_PDFS);
        const has = (await requestAsPromise(pdfs.count(hash))) > 0;
        if (!has) pdfs.put({ hash, bytes });
        const sessions = tx.objectStore(STORE_SESSIONS);
        const existing = (await requestAsPromise(sessions.get(hash))) as SessionRecord | undefined;
        sessions.put({
          hash,
          name,
          size: bytes.byteLength,
          savedAt: Date.now(),
          project: existing?.project ?? '',
          thumb: existing?.thumb ?? null,
          pageSize: existing?.pageSize ?? null,
        } satisfies SessionRecord);
        tx.objectStore(STORE_META).put({ key: LAST_KEY, hash });
      });
    },

    scheduleSave(hash, payload) {
      if (opts.disabled || destroyed) return;
      pending = { hash, payload };
      if (timer !== null) return; // leading deadline wins: a burst writes once
      timer = setTimeout(fire, debounceMs);
    },

    async flush() {
      if (timer !== null) {
        clearTimeout(timer);
        fire();
      }
      await inFlight;
    },

    async loadProject(hash) {
      const record = await loadSession(hash);
      return record?.project ? record.project : null;
    },

    loadSession,

    async loadPdf(hash) {
      const row = await read(STORE_PDFS, (s) =>
        requestAsPromise(s.get(hash) as IDBRequest<{ hash: string; bytes: ArrayBuffer } | undefined>),
      );
      return row?.bytes ?? null;
    },

    listRecent,

    async lastHash() {
      const row = await read(STORE_META, (s) =>
        requestAsPromise(s.get(LAST_KEY) as IDBRequest<{ key: string; hash: string } | undefined>),
      );
      return row?.hash ?? null;
    },

    async clearAll() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pending = null;
      await write([STORE_SESSIONS, STORE_PDFS, STORE_META], (tx) => {
        tx.objectStore(STORE_SESSIONS).clear();
        tx.objectStore(STORE_PDFS).clear();
        tx.objectStore(STORE_META).clear();
      });
    },

    async remove(hash) {
      await write([STORE_SESSIONS, STORE_PDFS], (tx) => {
        tx.objectStore(STORE_SESSIONS).delete(hash);
        tx.objectStore(STORE_PDFS).delete(hash);
      });
    },

    destroy() {
      destroyed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      pending = null;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Thumbnail                                                           */
/* ------------------------------------------------------------------ */

/**
 * Downscale the live preview canvas to a `data:` URL for the Recent card.
 *
 * JPEG at 0.7 keeps a 320 px card under ~12 KB, which matters because it is
 * rewritten on every debounced save. Returns `null` for a canvas that has not
 * been painted yet, or one the browser refuses to read back.
 */
export function thumbnailFrom(
  canvas: HTMLCanvasElement | null | undefined,
  maxWidth = 320,
): string | null {
  if (!canvas || canvas.width < 2 || canvas.height < 2) return null;
  try {
    const k = Math.min(1, maxWidth / canvas.width);
    const w = Math.max(1, Math.round(canvas.width * k));
    const h = Math.max(1, Math.round(canvas.height * k));
    const small = document.createElement('canvas');
    small.width = w;
    small.height = h;
    const ctx = small.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0, w, h);
    return small.toDataURL('image/jpeg', 0.7);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* "Show me the recent files" request                                  */
/* ------------------------------------------------------------------ */

/**
 * The top bar's Recent button and the start panel live on opposite sides of the
 * wiring (`src/ui/topbar.ts` is built by the panel, the panel is built by
 * `src/main.ts`), and neither owns the other. One window event beats threading
 * an optional callback through two constructors.
 */
export const RECENT_EVENT = 'plan-render:recent';

export function requestRecentPanel(): void {
  window.dispatchEvent(new CustomEvent(RECENT_EVENT));
}

export function onRecentPanelRequest(fn: () => void): () => void {
  const handler = (): void => fn();
  window.addEventListener(RECENT_EVENT, handler);
  return () => window.removeEventListener(RECENT_EVENT, handler);
}

/* ------------------------------------------------------------------ */
/* Empty state / start panel                                           */
/* ------------------------------------------------------------------ */

export interface StartPanelCallbacks {
  /** A PDF was picked with the panel's own file button. */
  onOpenFile(file: File): void;
  /** "Resume last session", or a Recent card, was clicked. */
  onResume(hash: string): void;
  /** Clear-all was confirmed. */
  onClearAll(): void;
}

export interface StartPanel {
  el: HTMLElement;
  readonly visible: boolean;
  /**
   * Render `records` and show the panel. `lastHash` gets the Resume button.
   * `dismissable` adds the close affordance (and the Escape binding) — true
   * when a plan is already open behind the overlay, false for the empty state,
   * where there is nothing to go back to.
   */
  show(records: SessionRecord[], lastHash: string | null, dismissable?: boolean): void;
  hide(): void;
  setStatus(text: string): void;
  destroy(): void;
}

/**
 * The empty-state overlay: open a PDF, resume the last session, or pick one of
 * the recent ones off a card with its own last-render thumbnail.
 *
 * It covers the whole app rather than just the viewport — with nothing loaded
 * the layer list and the inspector are empty boxes, and there is no second
 * thing to look at.
 */
export function createStartPanel(cb: StartPanelCallbacks): StartPanel {
  const disposers: (() => void)[] = [];
  let shown = false;
  let confirmingClear = false;

  const fileInput = el('input', {
    class: 'pr-file',
    attrs: { type: 'file', accept: 'application/pdf,.pdf' },
  });
  fileInput.hidden = true;
  disposers.push(
    on(fileInput, 'change', () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (file) cb.onOpenFile(file);
    }),
  );

  const openBtn = el(
    'button',
    { class: 'pr-btn pr-btn-accent pr-start-open', attrs: { type: 'button' } },
    el('span', { text: 'Open a PDF' }),
  );
  disposers.push(on(openBtn, 'click', () => fileInput.click()));

  const resumeBtn = el(
    'button',
    { class: 'pr-btn pr-btn-primary', attrs: { type: 'button' } },
    el('span', { text: 'Resume last session' }),
  );
  resumeBtn.hidden = true;

  const clearBtn = el('button', {
    class: 'pr-btn pr-btn-icon pr-start-clear',
    attrs: { type: 'button', title: 'Delete every saved session and PDF' },
    text: 'Clear all',
  });
  disposers.push(
    on(clearBtn, 'click', () => {
      if (!confirmingClear) {
        confirmingClear = true;
        clearBtn.textContent = 'Really clear?';
        clearBtn.classList.add('is-armed');
        setTimeout(() => {
          if (!confirmingClear) return;
          confirmingClear = false;
          clearBtn.textContent = 'Clear all';
          clearBtn.classList.remove('is-armed');
        }, 4000);
        return;
      }
      confirmingClear = false;
      clearBtn.textContent = 'Clear all';
      clearBtn.classList.remove('is-armed');
      cb.onClearAll();
    }),
  );

  const recentHead = el('div', { class: 'pr-start-subhead', text: 'Recent files' });
  const recentList = el('div', { class: 'pr-start-recent' });
  const empty = el('p', {
    class: 'pr-start-empty',
    text: 'Nothing saved yet — open a PDF and every change is kept here.',
  });
  const status = el('p', { class: 'pr-start-status' });

  const closeBtn = el('button', {
    class: 'pr-start-close',
    attrs: { type: 'button', title: 'Back to the plan (Esc)', 'aria-label': 'Close' },
    text: '×',
  });
  closeBtn.hidden = true;
  disposers.push(on(closeBtn, 'click', () => panel.hide()));
  disposers.push(
    on(window, 'keydown', ((ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !shown || closeBtn.hidden) return;
      ev.preventDefault();
      panel.hide();
    }) as EventListener),
  );

  const card = el(
    'div',
    { class: 'pr-start-card' },
    closeBtn,
    el('div', { class: 'pr-start-title', text: 'Plan Render' }),
    el('p', {
      class: 'pr-start-lede',
      text: 'Open a CAD site plan with optional-content layers, or pick up where you left off.',
    }),
    el('div', { class: 'pr-start-actions' }, openBtn, resumeBtn),
    recentHead,
    recentList,
    empty,
    el('div', { class: 'pr-start-foot' }, clearBtn, status),
    fileInput,
  );

  const root = el('div', { class: 'pr-start' }, card);
  root.hidden = true;

  function renderRecents(records: SessionRecord[], lastHash: string | null): void {
    recentList.replaceChildren();
    const usable = records.filter((r) => r.project);
    empty.hidden = usable.length > 0;
    recentHead.hidden = usable.length === 0;

    const last = usable.find((r) => r.hash === lastHash) ?? usable[0] ?? null;
    resumeBtn.hidden = last === null;
    if (last) {
      resumeBtn.title = `${last.name} · ${relativeTime(last.savedAt)}`;
      const handler = (): void => cb.onResume(last.hash);
      resumeBtn.onclick = handler;
    }

    for (const record of usable) {
      const thumb = record.thumb
        ? el('img', {
            class: 'pr-start-thumb',
            attrs: { src: record.thumb, alt: '', loading: 'lazy', decoding: 'async' },
          })
        : el('div', { class: 'pr-start-thumb is-blank', text: '◳' });
      const item = el(
        'button',
        {
          class: 'pr-start-item',
          attrs: { type: 'button', title: `${record.name} — ${new Date(record.savedAt).toLocaleString()}` },
          dataset: { hash: record.hash },
        },
        thumb,
        el(
          'span',
          { class: 'pr-start-meta' },
          el('span', { class: 'pr-start-name', text: record.name }),
          el(
            'span',
            { class: 'pr-start-when', text: relativeTime(record.savedAt) },
          ),
        ),
      );
      if (record.hash === lastHash) item.classList.add('is-last');
      on(item, 'click', () => cb.onResume(record.hash));
      recentList.appendChild(item);
    }
  }

  const panel: StartPanel = {
    el: root,
    get visible() {
      return shown;
    },
    show(records, lastHash, dismissable = false) {
      renderRecents(records, lastHash);
      closeBtn.hidden = !dismissable;
      root.hidden = false;
      shown = true;
    },
    hide() {
      root.hidden = true;
      shown = false;
    },
    setStatus(text) {
      status.textContent = text;
    },
    destroy() {
      for (const d of disposers) d();
      root.remove();
    },
  };
  return panel;
}

/** "3 minutes ago" / "yesterday" — a timestamp nobody has to decode. */
export function relativeTime(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
  const d = Math.round(h / 24);
  if (d === 1) return 'yesterday';
  if (d < 30) return `${d} days ago`;
  return new Date(at).toLocaleDateString();
}
