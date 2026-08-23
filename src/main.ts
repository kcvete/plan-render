/**
 * Plan Render — application wiring.
 *
 * This is the integration point where the four modules meet:
 *
 *   src/core    PDF bytes         -> PlanDocument        (loadPlanDocument)
 *   src/ui      PlanDocument      -> Project + controls  (createPlanPanel)
 *   src/engine  Project + doc     -> pixels              (PlanRenderer, exportPng)
 *   src/assets  procedural art    -> textures + sprites  (injected into the engine)
 *
 * Data flow, once:
 *
 *   open(pdf) -> doc -> panel.setDocument(doc) -> applyPresetById('moody')
 *             -> store emits Project -> onRender(req) -> renderer.renderTo(canvas)
 *
 * The `window.planRender` object at the bottom is a contract, not a convenience:
 * `scripts/screenshot.ts` drives the app entirely through it.
 */

import './style.css';
import { loadPlanDocument } from './core/loadPdf';
import { configurePdfWorker, PDFJS_ASSETS } from './core/pdfWorker';
import { createProject, parseProject, retargetProject, serializeProject } from './core/project';
import { getTextureThumbnailData, toDataUrl } from './assets';
import { onImportedAssetsChanged } from './assets/imported';
import { generateTexture } from './assets/textures';
import { generateTreeSprites } from './assets/sprites';
import { createCanvas, exportPngWith, PlanRenderer, setAssetProvider, type AnyCanvas } from './engine';
import {
  createPlanPanel,
  NO_STYLING_PRESET,
  setTextureThumbProvider,
  type RenderRequest,
} from './ui';
import {
  createPersistence,
  createStartPanel,
  hashBytes,
  onRecentPanelRequest,
  thumbnailFrom,
  type SessionRecord,
} from './ui/persist';
import type { AssetWorkerRequest, AssetWorkerResponse } from './assetWorker';
import { NO_LAYER } from './types';
import type { AssetProvider, PlanDocument, Project, TextureId } from './types';

/** Sample shipped with the repo. `public/samples` in a build, `/samples` in dev. */
const SAMPLE_URL = 'samples/tloris.pdf';
const DEFAULT_PRESET = 'moody';

/* ------------------------------------------------------------------ */
/* Wire the real procedural art into the engine and the UI swatches     */
/* ------------------------------------------------------------------ */

setAssetProvider(workerAssetProvider());

/**
 * Run the procedural generators in a worker (see `assetWorker.ts`) so a zoom
 * that needs new texture/sprite resolutions never blocks input. Same code,
 * same pixels; falls back to the in-thread generators if the worker cannot
 * start or a request fails.
 */
function workerAssetProvider(): AssetProvider {
  const fallback: AssetProvider = { generateTexture, generateTreeSprites };
  let worker: Worker | null = null;
  try {
    worker = new Worker(new URL('./assetWorker.ts', import.meta.url), { type: 'module' });
  } catch (err) {
    console.warn('plan-render: asset worker unavailable, generating on the main thread', err);
    return fallback;
  }
  const pending = new Map<number, { resolve: (v: AssetWorkerResponse) => void; reject: (e: unknown) => void }>();
  let nextId = 1;
  worker.onmessage = (ev: MessageEvent<AssetWorkerResponse>) => {
    const entry = pending.get(ev.data.id);
    if (!entry) return;
    pending.delete(ev.data.id);
    if ('error' in ev.data) entry.reject(new Error(ev.data.error));
    else entry.resolve(ev.data);
  };
  worker.onerror = (ev) => {
    console.warn('plan-render: asset worker failed, falling back to the main thread', ev.message);
    for (const entry of pending.values()) entry.reject(new Error(ev.message));
    pending.clear();
    worker?.terminate();
    worker = null;
  };
  const ask = (msg: Omit<AssetWorkerRequest, 'id'>): Promise<AssetWorkerResponse> =>
    new Promise((resolve, reject) => {
      if (!worker) {
        reject(new Error('worker gone'));
        return;
      }
      const id = nextId++;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, ...msg });
    });
  return {
    async generateTexture(req) {
      try {
        const res = await ask({ kind: 'texture', req });
        if ('bitmap' in res) return res.bitmap;
      } catch {
        /* fall through */
      }
      return fallback.generateTexture(req);
    },
    async generateTreeSprites(req) {
      try {
        const res = await ask({ kind: 'sprites', req });
        if ('sprites' in res) return res.sprites;
      } catch {
        /* fall through */
      }
      return fallback.generateTreeSprites(req);
    },
  };
}

setTextureThumbProvider((id: TextureId, size: number) => {
  try {
    // Must be a DOM canvas: the inspector wants a `data:` URL synchronously and
    // only `HTMLCanvasElement` has `toDataURL`. `toCanvas()` prefers an
    // `OffscreenCanvas` wherever one exists — i.e. always — so going through it
    // made this provider dead code and the dropdowns fell back to the UI's
    // hand-painted approximations.
    return toDataUrl(getTextureThumbnailData(id, size));
  } catch (err) {
    console.warn('plan-render: texture thumbnail failed', err);
    return null;
  }
});

/* ------------------------------------------------------------------ */
/* App state                                                           */
/* ------------------------------------------------------------------ */

interface Timings {
  /** Milliseconds spent extracting the PDF. */
  loadMs: number;
  /** Milliseconds of the most recent preview frame. */
  renderMs: number;
  /** Milliseconds of the most recent PNG export. */
  exportMs: number;
  /** Pixel dimensions of the most recent export. */
  exportSize: [number, number] | null;
}

let doc: PlanDocument | null = null;
let project: Project | null = null;
let renderer: PlanRenderer | null = null;
/** SHA-256 of the open PDF — the key every saved session is filed under. */
let docHash: string | null = null;
let docName = 'document';
/**
 * A private copy of the open PDF's bytes, so switching page can re-extract
 * without asking for the file again.
 *
 * It has to be a *copy*: pdf.js takes ownership of (and detaches) whatever
 * buffer it is handed, so the one the caller passed in is gone by the time the
 * document resolves. The session store keeps its own copy for the same reason.
 */
let docBytes: ArrayBuffer | null = null;
/** 1-based page of {@link docBytes} that {@link doc} was extracted from. */
let docPage = 1;
let docPageCount = 1;
/** Aborts the in-flight preview when a newer frame is requested. */
let renderToken = 0;
let renderAbort: AbortController | null = null;
let exportAbort: AbortController | null = null;
let framesPainted = 0;

/**
 * The last full frame, kept off-screen. While the user pans or zooms the
 * visible canvas is repainted by *transforming this* (a single drawImage),
 * and a crisp re-render is scheduled once the gesture has been quiet for
 * {@link CRISP_DELAY_MS}. Renders go into the back buffer first, so a frame
 * that is superseded mid-flight never reaches the screen.
 */
const CRISP_DELAY_MS = 150;
let back: AnyCanvas | null = null;
interface FrameGeom {
  viewport: RenderRequest['viewport'];
  /** Device px per page pt. */
  pxPerPt: number;
  width: number;
  height: number;
  preview: boolean;
}
let lastFrame: FrameGeom | null = null;

function sameGeom(a: FrameGeom, req: RenderRequest): boolean {
  return (
    a.width === req.width &&
    a.height === req.height &&
    a.pxPerPt === req.dpi / 72 &&
    a.viewport.x === req.viewport.x &&
    a.viewport.y === req.viewport.y
  );
}
let crispTimer: ReturnType<typeof setTimeout> | null = null;
let blitsPainted = 0;

const timings: Timings = { loadMs: 0, renderMs: 0, exportMs: 0, exportSize: null };

/* ------------------------------------------------------------------ */
/* Panel                                                               */
/* ------------------------------------------------------------------ */

const panel = createPlanPanel({
  onProjectChange(next) {
    project = next;
    panel.invalidate({ preview: false });
  },

  onPresetImport(next) {
    project = next;
  },

  onPresetApplied(presetId, next) {
    project = next;
    panel.setStatus(`Preset: ${presetId}`);
  },

  onExport(dpi) {
    void runExport(dpi);
  },

  async onOpenFile(file, opts) {
    await openPdf(await file.arrayBuffer(), file.name, {
      preset: opts?.preset,
    });
    startPanel.hide();
  },

  onPageChange(page) {
    void switchPage(page);
  },

  onExportAllPresets(dpi) {
    void exportAllPresets(dpi);
  },

  onRender(req) {
    void paint(req);
  },
});

const host = document.querySelector<HTMLElement>('#app') ?? document.body;
panel.mount(host);

/* ------------------------------------------------------------------ */
/* Autosave + the empty state                                          */
/* ------------------------------------------------------------------ */

/**
 * `?fresh=1` opts out of both halves of the session store: nothing is read back
 * on open, nothing is written. The Playwright suites use it to get a cold app.
 */
const FRESH = new URLSearchParams(location.search).get('fresh') === '1';
const persistence = createPersistence({ disabled: FRESH });

/**
 * Every history commit schedules a debounced write. The payload is a thunk, so
 * a slider that commits fifty projects in a second serialises the *last* one,
 * once, and grabs the thumbnail from a canvas that has settled.
 *
 * The thunk runs a second after the commit that queued it, by which time the
 * app may have moved on to another PDF — so it re-checks that the document it
 * is about to serialise is still the one this job was filed under. Without that
 * guard, opening a second plan wrote the second plan's project into the *first*
 * plan's session record, and reopening the first restored the wrong styling.
 * `openPdf` clears `docHash` before it touches the panel, which is the other
 * half of the same fix.
 */
function scheduleSessionSave(): void {
  const jobHash = docHash;
  if (!jobHash) return;
  persistence.scheduleSave(jobHash, () => {
    const current = panel.store.project;
    if (!current || !doc || docHash !== jobHash) return null;
    return {
      project: serializeProject(current, doc),
      thumb: thumbnailFrom(panel.canvas),
      pageSize: { width: doc.pageSize.width, height: doc.pageSize.height },
      name: docName,
    };
  });
}

panel.store.onCommit(scheduleSessionSave);

/**
 * Imported art is the one asset whose pixels can change while its id does not:
 * re-importing a file with a different seamless mode, or deleting it, leaves
 * `custom:<hash>` exactly as it was (`src/assets/imported.ts` says so in its
 * header, and the picker relies on it).
 *
 * The engine's asset cache listens for the same broadcast and drops its
 * `custom:` entries — but the *layer* raster cache is keyed on serialized style
 * content, which has not changed, so the plan kept showing the old (or the
 * deleted) art until some unrelated edit happened to invalidate that layer.
 * Nothing else clears it: `clearLayerCache` is otherwise only reachable through
 * the automation API. So drop the rasters and repaint.
 */
onImportedAssetsChanged(() => {
  renderer?.clearLayerCache();
  // The engine hears the same broadcast as a DOM event, and `emit()` runs the
  // direct subscribers *first* — so repaint on the next microtask, by which
  // time `engine/assets.ts` has actually evicted the stale `custom:` bitmaps.
  queueMicrotask(() => void renderNow());
});

// A reload or a closed tab must not lose the last second of edits.
window.addEventListener('pagehide', () => void persistence.flush());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') void persistence.flush();
});

const startPanel = createStartPanel({
  onOpenFile(file) {
    void (async () => {
      startPanel.setStatus(`Opening ${file.name}…`);
      try {
        await openPdf(await file.arrayBuffer(), file.name);
        startPanel.hide();
      } catch (err) {
        startPanel.setStatus(`Failed to open ${file.name}: ${String(err)}`);
      }
    })();
  },
  onResume(hash) {
    void resumeSession(hash);
  },
  onClearAll() {
    void (async () => {
      await persistence.clearAll();
      startPanel.setStatus('Cleared every saved session.');
      await refreshStartPanel();
    })();
  },
});
host.appendChild(startPanel.el);
onRecentPanelRequest(() => void refreshStartPanel({ show: true }));

/** Re-read the session list and (re)paint the empty state. */
async function refreshStartPanel(opts: { show?: boolean } = {}): Promise<SessionRecord[]> {
  const [records, last] = await Promise.all([persistence.listRecent(), persistence.lastHash()]);
  // Closeable only when there is a plan behind it to go back to.
  if (opts.show || startPanel.visible) startPanel.show(records, last, doc !== null);
  return records;
}

/** Reopen a stored PDF; `openPdf` finds its saved project by the same hash. */
async function resumeSession(hash: string): Promise<void> {
  const record = await persistence.loadSession(hash);
  const bytes = await persistence.loadPdf(hash);
  if (!bytes) {
    startPanel.setStatus('That PDF is no longer stored — open the file again.');
    await persistence.remove(hash);
    await refreshStartPanel({ show: true });
    return;
  }
  startPanel.setStatus(`Restoring ${record?.name ?? 'session'}…`);
  try {
    await openPdf(bytes, record?.name ?? 'document.pdf');
    startPanel.hide();
  } catch (err) {
    startPanel.setStatus(`Could not restore that session: ${String(err)}`);
  }
}

/* ------------------------------------------------------------------ */
/* Loading                                                            */
/* ------------------------------------------------------------------ */

/**
 * Open a PDF, hand the panel the new document, and file it in the session store.
 *
 * The autosave handshake around {@link loadDocument} is the point of this
 * wrapper. `docHash` is what a queued save is filed under, and every `panel.*`
 * call in the load commits — so the load has to (a) land the previous
 * document's outstanding write first and (b) stop accepting saves until the new
 * hash is in place. Without that, opening a second plan wrote the second one's
 * project into the *first* one's record and quietly destroyed its styling.
 */
export interface OpenOptions {
  /** `false` skips the saved-session lookup (used by `?fresh=1` paths). */
  restore?: boolean;
  /** 1-based page to extract. Default 1, clamped to the document. */
  page?: number;
  /**
   * Styling the freshly-loaded document opens with: a preset id, `null` for
   * "no styling at all" (the PDF's own colours — see `presets.original`), or
   * omitted for {@link DEFAULT_PRESET}.
   */
  preset?: string | null;
  /**
   * Carry this project across instead of applying a preset — used by
   * {@link switchPage}, and only honoured when every one of its styled layers
   * re-keys onto the new page (see `retargetProject`).
   */
  retain?: Project | null;
  /** Skip the session write. Set for a page switch: same file, same hash. */
  remember?: boolean;
}

/** `opts.preset` → the id to hand `applyPresetById`. */
function presetIdFor(opts: OpenOptions): string {
  if (opts.preset === null) return NO_STYLING_PRESET;
  return opts.preset ?? DEFAULT_PRESET;
}

async function openPdf(
  source: ArrayBuffer | string,
  label = 'document',
  opts: OpenOptions = {},
): Promise<PlanDocument> {
  await persistence.flush();
  const previousHash = docHash;
  const previousDoc = doc;
  docHash = null;
  try {
    return await loadDocument(source, label, opts);
  } catch (err) {
    // The open failed before it replaced anything: the old plan is still on
    // screen, so it must keep autosaving under its own hash.
    if (doc === previousDoc) docHash = previousHash;
    throw err;
  }
}

async function loadDocument(
  source: ArrayBuffer | string,
  label: string,
  opts: OpenOptions,
): Promise<PlanDocument> {
  configurePdfWorker();
  const t0 = performance.now();
  const bytes =
    typeof source === 'string' ? await (await fetch(source)).arrayBuffer() : source;
  // pdf.js transfers the buffer to its worker, which detaches it — take the copy
  // the session store will keep (and hash) *before* handing the bytes over.
  const keep = bytes.slice(0);
  const hash = await hashBytes(keep);
  const savedJson = opts.restore === false ? null : await persistence.loadProject(hash);

  const loaded = await loadPlanDocument(bytes, { ...PDFJS_ASSETS, pageNumber: opts.page ?? 1 });
  timings.loadMs = performance.now() - t0;

  renderer?.dispose();
  doc = loaded.doc;
  renderer = new PlanRenderer(doc, true);
  framesPainted = 0;
  lastFrame = null;
  document.body.dataset.ready = 'false';
  // Kept for the page switcher; the load above detached the buffer it was given.
  docBytes = keep.slice(0);
  docPage = loaded.pageIndex;
  docPageCount = loaded.pageCount;

  panel.setDocument(doc);
  panel.store.setPage(loaded.pageIndex, loaded.pageCount);
  panel.setHint(null);

  // A session saved for these exact bytes wins over the default preset. It is
  // still re-keyed through `retargetProject`: the styles were written against
  // *a* set of OCG ids, and pdf.js only promises those within one load.
  let restored: Project | null = null;
  if (savedJson) {
    try {
      restored = retargetProject(doc, parseProject(savedJson)).project;
    } catch (err) {
      console.warn('plan-render: saved session could not be restored', err);
    }
  }

  // Keep the styling across a page switch when the new page carries the same
  // CAD layers (the usual case for a multi-sheet drawing set); a half-matched
  // project looks broken, so `carryProject` is all-or-nothing.
  const carried = opts.retain ? carryProject(doc, opts.retain) : null;

  if (carried) {
    project = carried;
    panel.setProject(carried);
  } else if (restored) {
    project = restored;
    panel.setProject(restored);
  } else {
    // A PDF with no optional-content groups has no layer names for a preset to
    // key on, so every styling preset reduces to its `'*'` entry — which for
    // Moody, Blueprint, Paper, Flat and Night is "nothing paints". The sheet
    // came out blank with a status line reporting a successful parse, which
    // reads as a broken renderer. Open it as-is instead, and say why.
    const wanted = presetIdFor(opts);
    // Not `layers.length === 0`: core always synthesises one `NO_LAYER` bucket
    // for content that sits outside any `/OC … BDC` block, so a PDF with no
    // optional content at all still reports exactly one layer — the one no
    // preset can name.
    const layerless =
      doc.layers.every((l) => l.id === NO_LAYER) && wanted !== NO_STYLING_PRESET;
    const chosen = layerless ? NO_STYLING_PRESET : wanted;
    // `applyPresetById` builds the Project, pushes it into the store and asks
    // for a repaint. If the preset id is unknown we still need *a* project.
    project = panel.applyPresetById(chosen) ?? createProject(doc, label);
    panel.setProject(project);
    if (layerless) {
      panel.setHint(
        `${label} has no PDF layers (OCGs), so the “${wanted}” preset — which styles ` +
          `layers by name — would render a blank sheet. Showing the file as it draws itself.`,
        {
          label: `Apply ${wanted} anyway`,
          onClick: () => {
            const next = panel.applyPresetById(wanted);
            if (next) project = next;
          },
        },
      );
    }
  }
  // Whatever we landed on is the base state: there is nothing before an open.
  panel.store.resetHistory(project);
  panel.fit();

  docHash = hash;
  docName = label;
  // Saves were suppressed for the whole load (see `openPdf`), so the state we
  // landed on — a preset or a restored session — has nothing queued behind it.
  scheduleSessionSave();
  if (opts.remember !== false) void persistence.rememberDocument(hash, label, keep);
  document.body.dataset.session = restored ? 'restored' : 'fresh';

  const pageNote = loaded.pageCount > 1 ? ` · page ${loaded.pageIndex}/${loaded.pageCount}` : '';
  panel.setStatus(
    `${label}${pageNote} · ${doc.pageSize.width.toFixed(0)}×${doc.pageSize.height.toFixed(0)} pt · ` +
      `${doc.layers.length} layers · ${doc.items.length.toLocaleString()} items · ` +
      `parsed in ${timings.loadMs.toFixed(0)} ms` +
      (restored ? ' · restored your last session' : ''),
  );
  return doc;
}

/**
 * Re-key `retained` onto `next`. Returns `null` unless *every* styled layer
 * found a home — a partial match silently drops half the styling, and the
 * requested preset is a better answer than that.
 */
function carryProject(next: PlanDocument, retained: Project): Project | null {
  const r = retargetProject(next, retained);
  // `total === 0` is not a failure: a sheet with no OCGs has no layer styles to
  // lose, and carrying still preserves the background, the grade, the
  // annotations and the labels — which is the point of "styles are per
  // document, view is per page".
  if (r.byId + r.byName < r.total) return null;
  return r.project;
}

/**
 * Show a different page of the PDF that is already open. Re-extracts from the
 * retained bytes — no file dialog, no refetch.
 *
 * The *styles* are per document and the *view* is per page: a drawing set is
 * one project whose sheets share layer names, so the project is carried across
 * and only the pan/zoom is refitted. `remember: false` keeps the session store
 * out of it — same file, same hash, and the saved project is the one that was
 * already filed.
 */
async function switchPage(page: number): Promise<void> {
  if (!docBytes) return;
  const target = Math.min(Math.max(1, Math.round(page) || 1), docPageCount);
  if (target === docPage) return;
  const retain = panel.store.project ?? project;
  const bytes = docBytes.slice(0); // this copy is the one pdf.js detaches
  try {
    panel.setBusy(true);
    await openPdf(bytes, docName, { page: target, retain, remember: false, restore: false });
    await renderNow();
  } catch (err) {
    console.error(err);
    panel.setStatus(`Could not open page ${target}: ${String(err)}`);
    // The failed load detached our copy; put the UI's page number back.
    panel.store.setPage(docPage, docPageCount);
  } finally {
    panel.setBusy(false);
  }
}

/* ------------------------------------------------------------------ */
/* Preview                                                             */
/* ------------------------------------------------------------------ */

async function paint(req: RenderRequest): Promise<void> {
  if (!doc || !project || !renderer) return;

  // Interactive pan/zoom: reuse the last frame and re-render once it settles.
  if (req.preview && back && lastFrame) {
    blitLastFrame(req);
    return;
  }

  const token = ++renderToken;
  renderAbort?.abort();
  const abort = new AbortController();
  renderAbort = abort;
  const t0 = performance.now();
  try {
    // The store's project is the freshest: `project` here only catches up on
    // the coalesced `onProjectChange`, which lags a slider drag by ~90 ms.
    const current = panel.store.project ?? project;
    back ??= createCanvas(req.width, req.height);
    await renderer.renderTo(back, current, {
      dpi: req.dpi,
      viewport: req.viewport,
      preview: req.preview,
      signal: abort.signal,
      // Never wait on texture synthesis for an interactive frame: paint with
      // whatever resolution exists and repaint when the exact one lands.
      allowStaleTextures: true,
    });
    if (token !== renderToken) return; // superseded mid-flight
    if (!req.preview && renderer.lastStaleAssets) {
      const r = renderer;
      void renderer.lastStaleAssets.then(() => {
        if (renderer !== r || token !== renderToken) return;
        const next = panel.renderRequest(false);
        if (next) void paint(next);
      });
    }
    lastFrame = {
      viewport: req.viewport,
      pxPerPt: req.dpi / 72,
      width: req.width,
      height: req.height,
      preview: req.preview,
    };
    // The view may have moved while this frame was in flight; if so, show it
    // transformed rather than snapping back to where the gesture started.
    const liveReq = panel.renderRequest(true);
    if (liveReq && !sameGeom(lastFrame, liveReq)) {
      blitLastFrame(liveReq);
    } else {
      const ctx = req.canvas.getContext('2d');
      if (ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        ctx.clearRect(0, 0, req.canvas.width, req.canvas.height);
        ctx.drawImage(back, 0, 0);
      }
    }
    timings.renderMs = performance.now() - t0;
    framesPainted++;
    document.body.dataset.ready = 'true';
    document.body.dataset.frames = String(framesPainted);
    if (!req.preview) panel.setStatus(`Rendered in ${timings.renderMs.toFixed(0)} ms`);
  } catch (err) {
    if (abort.signal.aborted) return; // superseded — expected
    console.error(err);
    panel.setStatus(`Render failed: ${String(err)}`);
  }
}

/** Paint the last full frame under the new view transform, then schedule a crisp one. */
function blitLastFrame(req: RenderRequest): void {
  if (!back || !lastFrame) return;
  const ctx = req.canvas.getContext('2d');
  if (!ctx) return;
  const s = req.dpi / 72;
  const k = s / lastFrame.pxPerPt;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, req.canvas.width, req.canvas.height);
  ctx.drawImage(
    back,
    0,
    0,
    lastFrame.width,
    lastFrame.height,
    (lastFrame.viewport.x - req.viewport.x) * s,
    (lastFrame.viewport.y - req.viewport.y) * s,
    lastFrame.width * k,
    lastFrame.height * k,
  );
  blitsPainted++;
  document.body.dataset.blits = String(blitsPainted);

  if (crispTimer !== null) clearTimeout(crispTimer);
  crispTimer = setTimeout(() => {
    crispTimer = null;
    // Skip when a full-quality frame for exactly this view already landed
    // (the viewport's own pointer-up repaint usually beats this timer).
    const next = panel.renderRequest(false);
    if (!next || (lastFrame && !lastFrame.preview && sameGeom(lastFrame, next))) return;
    void paint(next);
  }, CRISP_DELAY_MS);
}

/** Force a full-quality repaint and resolve once the pixels are on screen. */
async function renderNow(): Promise<number> {
  const req = panel.renderRequest(false);
  if (!req) return 0;
  await paint(req);
  return timings.renderMs;
}

/* ------------------------------------------------------------------ */
/* Export                                                              */
/* ------------------------------------------------------------------ */

async function renderPngBlob(
  dpi: number,
  /** Map this export's 0..1 into a wider run's progress (see `exportAllPresets`). */
  scaleProgress: (fraction: number) => number = (f) => f,
): Promise<Blob> {
  if (!doc || !project || !renderer) throw new Error('nothing loaded');
  exportAbort?.abort();
  const abort = new AbortController();
  exportAbort = abort;
  const t0 = performance.now();
  panel.setBusy(true, 0);
  try {
    const blob = await exportPngWith(renderer, project, {
      dpi,
      signal: abort.signal,
      onProgress: (f) => panel.setBusy(true, scaleProgress(f)),
    });
    timings.exportMs = performance.now() - t0;
    timings.exportSize = [
      Math.round((doc.pageSize.width * dpi) / 72),
      Math.round((doc.pageSize.height * dpi) / 72),
    ];
    return blob;
  } finally {
    panel.setBusy(false);
    if (exportAbort === abort) exportAbort = null;
  }
}

async function runExport(dpi: number): Promise<void> {
  try {
    const blob = await renderPngBlob(dpi);
    triggerDownload(blob, `plan-${dpi}dpi.png`);
    const [w, h] = timings.exportSize ?? [0, 0];
    panel.setStatus(
      `Exported ${w}×${h} px (${dpi} dpi, ${(blob.size / 1e6).toFixed(1)} MB) ` +
        `in ${(timings.exportMs / 1000).toFixed(1)} s`,
    );
  } catch (err) {
    console.error(err);
    panel.setStatus(`Export failed: ${String(err)}`);
  }
}

/**
 * Render one PNG per built-in preset at `dpi` and save them as a single zip.
 *
 * A zip rather than N downloads: Chrome silently drops a burst of same-tick
 * `a.click()` saves, and even spaced out it is six "keep / discard" prompts for
 * one action. `fflate` is already a dependency (the DXF export zips its
 * rasters) and is imported lazily here for the same reason it is there — a user
 * who never batch-exports never pays for it.
 *
 * Each preset is applied for real (the renderer has no "render as if"), so the
 * user's own styling is displaced while this runs. The store's project — the
 * freshest copy — is put back in a `finally`, together with the preset name the
 * picker was showing.
 *
 * Resolves with the number of PNGs written.
 */
export async function exportAllPresets(dpi: number): Promise<number> {
  if (!doc || !renderer) throw new Error('nothing loaded');
  const ids = panel.presetIds;
  const before = panel.store.project ?? project;
  const beforePresetId = panel.store.get().presetId;
  const files: Record<string, Uint8Array> = {};
  let written = 0;
  try {
    for (const [i, id] of ids.entries()) {
      panel.setStatus(`Rendering ${id} (${i + 1}/${ids.length}) at ${dpi} dpi…`);
      const next = panel.applyPresetById(id);
      if (!next) continue;
      project = next;
      // `renderPngBlob` drives the progress bar for the tiles of one preset;
      // scale it into this preset's slice of the whole run.
      const blob = await renderPngBlob(dpi, (f) => (i + f) / ids.length);
      files[`plan-${id}-${dpi}dpi.png`] = new Uint8Array(await blob.arrayBuffer());
      written++;
    }
    if (written === 0) throw new Error('no presets rendered');
    const { zipSync } = await import('fflate');
    // `level: 0` — a PNG is already deflated; re-deflating it costs seconds on
    // a 200 dpi sheet and saves well under a percent.
    const zipped = zipSync(files, { level: 0 });
    const bytes = new Uint8Array(zipped.length);
    bytes.set(zipped);
    const blob = new Blob([bytes], { type: 'application/zip' });
    triggerDownload(blob, `plan-presets-${dpi}dpi.zip`);
    panel.setStatus(
      `Exported ${written} preset${written === 1 ? '' : 's'} at ${dpi} dpi ` +
        `(${(blob.size / 1e6).toFixed(1)} MB zip)`,
    );
  } catch (err) {
    console.error(err);
    panel.setStatus(`Export all presets failed: ${String(err)}`);
  } finally {
    if (before) {
      project = before;
      panel.setProject(before);
    }
    panel.store.setPresetId(beforePresetId);
    panel.setBusy(false);
  }
  return written;
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/* ------------------------------------------------------------------ */
/* Automation contract — used by scripts/screenshot.ts                 */
/* ------------------------------------------------------------------ */

export interface PlanRenderApi {
  /**
   * Load a PDF from a URL or raw bytes. Resolves once the preview is drawn.
   * `opts.preset` picks the styling it opens with (`null` = none at all).
   */
  open(source: string | ArrayBuffer, opts?: { preset?: string | null }): Promise<void>;
  /** Apply a named preset (e.g. `'moody'`). Resolves once redrawn. */
  applyPreset(name: string): Promise<void>;
  /** Render at `dpi` and return a PNG data URL. */
  exportPng(dpi: number): Promise<string>;
  /** Render every built-in preset at `dpi` into one zip. Resolves with the count. */
  exportAllPresets(dpi: number): Promise<number>;
  /**
   * Switch to another page of the open PDF (1-based). Resolves once redrawn.
   * A no-op when nothing is loaded or that page is already showing.
   */
  setPage(page: number): Promise<void>;
  /** Pages in the open PDF (1 when unknown). */
  readonly pageCount: number;
  /** 1-based page currently extracted. */
  readonly pageIndex: number;
  /** Text labels on the sheet, as the project carries them. */
  readonly labels: readonly unknown[];
  /** Import a serialized project (preset JSON). */
  importProject(json: string): Promise<void>;
  /** Force a full-quality repaint; resolves with the frame time in ms. */
  render(): Promise<number>;
  /** Fit the page in the viewport. */
  fit(): void;
  /** The extracted document, once loaded. */
  readonly doc: PlanDocument | null;
  readonly project: Project | null;
  /** True once a frame has been painted. */
  readonly ready: boolean;
  /** Load / render / export timings, for the benchmark harness. */
  readonly timings: Timings;
  /** Names of the built-in presets. */
  readonly presetIds: string[];
  /** Timing breakdown of the last painted frame (diagnostics). */
  readonly profile: unknown;
  /** Flush the canvas after every render stage so `profile` is attributable. */
  profileSync: boolean;
  /** Drop the per-layer raster + geometry caches (benchmarks). */
  clearCaches(): void;

  /* --- history + session, for scripts/history-test.ts ----------------- */

  /** Step back one undo entry and repaint. Resolves `false` at the bottom. */
  undo(): Promise<boolean>;
  /** Step forward one undo entry and repaint. */
  redo(): Promise<boolean>;
  /** Undo/redo availability and the labels behind the toolbar buttons. */
  readonly history: {
    canUndo: boolean;
    canRedo: boolean;
    index: number;
    length: number;
    undoLabel: string | null;
    redoLabel: string | null;
  };
  /** Close the coalescing group, as a pointer-up would. */
  sealHistory(): void;
  /** Write any pending autosave now. */
  saveNow(): Promise<void>;
  /** Project JSON stored for the open document, or `null`. */
  savedProject(): Promise<string | null>;
  /** Recent sessions, newest first (thumbnails stripped — they are large). */
  recentSessions(): Promise<{ hash: string; name: string; savedAt: number; hasThumb: boolean }[]>;
  /** Wipe the session store. */
  clearSessions(): Promise<void>;
  /** `'restored'` when the open document came back from a saved session. */
  readonly sessionState: string;
}

const api: PlanRenderApi = {
  async open(source, opts) {
    await openPdf(source, undefined, { preset: opts?.preset });
    await renderNow();
  },

  async applyPreset(name) {
    const next = panel.applyPresetById(name);
    if (!next) throw new Error(`unknown preset: ${name}`);
    project = next;
    await renderNow();
  },

  async exportPng(dpi) {
    const blob = await renderPngBlob(dpi);
    return await blobToDataUrl(blob);
  },

  exportAllPresets,

  async setPage(page) {
    await switchPage(page);
  },

  get pageCount() {
    return docPageCount;
  },
  get pageIndex() {
    return docPage;
  },
  get labels() {
    return panel.store.labels();
  },

  async importProject(json) {
    const parsed = parseProject(json);
    // Same re-keying the import button does: preset ids are per-document.
    const next = doc ? retargetProject(doc, parsed).project : parsed;
    project = next;
    panel.setProject(next);
    await renderNow();
  },

  render: renderNow,

  fit() {
    panel.fit();
  },

  get doc() {
    return doc;
  },
  get project() {
    return project;
  },
  get ready() {
    return document.body.dataset.ready === 'true';
  },
  get timings() {
    return timings;
  },
  get presetIds() {
    return panel.presetIds;
  },
  get profile() {
    return renderer?.lastProfile ?? null;
  },
  set profileSync(on: boolean) {
    if (renderer) renderer.profileSync = on;
  },
  clearCaches() {
    renderer?.clearLayerCache();
  },

  async undo() {
    const moved = panel.store.undo();
    if (moved) await renderNow();
    return moved;
  },

  async redo() {
    const moved = panel.store.redo();
    if (moved) await renderNow();
    return moved;
  },

  get history() {
    return panel.store.history;
  },

  sealHistory() {
    panel.store.sealHistory();
  },

  async saveNow() {
    await persistence.flush();
  },

  async savedProject() {
    return docHash ? await persistence.loadProject(docHash) : null;
  },

  async recentSessions() {
    const records = await persistence.listRecent();
    return records.map((r) => ({
      hash: r.hash,
      name: r.name,
      savedAt: r.savedAt,
      hasThumb: r.thumb !== null,
    }));
  },

  async clearSessions() {
    await persistence.clearAll();
  },

  get sessionState() {
    return document.body.dataset.session ?? 'none';
  },
};

async function blobToDataUrl(blob: Blob): Promise<string> {
  const buffer = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < buffer.length; i += CHUNK) {
    binary += String.fromCharCode(...buffer.subarray(i, i + CHUNK));
  }
  return `data:image/png;base64,${btoa(binary)}`;
}

declare global {
  interface Window {
    planRender: PlanRenderApi;
  }
}

window.planRender = api;

/* ------------------------------------------------------------------ */
/* Auto-load the sample                                                */
/* ------------------------------------------------------------------ */

/**
 * `?sample=1` loads `samples/tloris.pdf` on boot — the screenshot harness and
 * day-to-day development both rely on it. In dev it is the default (there is
 * nothing else to look at); a production build starts empty unless asked.
 */
function wantsSample(): boolean {
  const q = new URLSearchParams(location.search).get('sample');
  if (q !== null) return q !== '0' && q !== 'false';
  return import.meta.env.DEV;
}

/**
 * `?preset=<id>` picks the styling the auto-loaded sample opens with —
 * `?sample=1&preset=original` boots straight into the unstyled plan, which is
 * how a reviewer sees what the file actually contains.
 *
 * Returns `undefined` when the param is absent, which is what keeps
 * `scripts/screenshot.ts` (plain `?sample=1`) on Moody and its reference PNG
 * byte-stable.
 */
function requestedPreset(): string | undefined {
  const q = new URLSearchParams(location.search).get('preset');
  return q === null || q === '' ? undefined : q;
}

/** `?page=<n>` opens a multi-page PDF on that sheet. 1-based, clamped. */
function requestedPage(): number | undefined {
  const q = Number(new URLSearchParams(location.search).get('page'));
  return Number.isFinite(q) && q >= 1 ? Math.round(q) : undefined;
}

if (wantsSample()) {
  void openPdf(SAMPLE_URL, 'tloris.pdf', {
    preset: requestedPreset(),
    page: requestedPage(),
  }).catch((err: unknown) => {
    // The sample is not shipped in public builds (GitHub Pages): fall back to
    // the empty state with an Open-PDF hint instead of an error.
    panel.setStatus(`Sample ${SAMPLE_URL} is not available here — open a PDF to start.`);
    console.warn('sample not available:', err);
    void refreshStartPanel({ show: true });
  });
} else {
  // Nothing to load: show the empty state, with whatever sessions survive.
  void refreshStartPanel({ show: true });
}
