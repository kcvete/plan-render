# Plan Render

A browser tool that loads a CAD site-plan PDF with optional-content layers
(OCGs), lists those layers, and lets you restyle each one — flat colour or
seamless procedural texture, stroke treatment, edge feather / inner shadow /
drop shadow / grain, and "symbol replace" that swaps filled circles for
randomised top-down tree sprites. Plus a global background, pan/zoom preview,
JSON presets, and PNG export up to ~200 dpi of a 3370×2384 pt page.

```bash
npm install
npx playwright install chromium
npm run dev
```

The whole `samples/` directory is gitignored — the plan it holds is a client
file, not ours to publish. Everything below that names `samples/tloris.pdf`
(the screenshot harness, `dump-layers`, and every test that needs real
geometry) therefore only runs against a copy you put there yourself; the app
itself needs nothing from it.

| command | what it does |
| --- | --- |
| `npm run dev` | dev server (copies pdf.js font/cmap data first) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | typecheck + production build |
| `npm run dump-layers` | per-layer item counts and colours for `samples/tloris.pdf` |
| `npm run screenshot` | boots vite + chromium, writes `out/demo-<preset>.png` and `out/ui.png` |
| `npm run test:engine` | engine assertions (paint, tiling, effects, 200 dpi export) |
| `npm run test:ui` | shortcuts, the Original preset, label placement, multi-page → `out/port/` |
| `npm run tile-blur` | tiled vs single-canvas delta at 200 dpi → `out/tile-blur/` |
| `npm run test:text` | text placement and rotation against reference crops |
| `npm run test:pdf-export` | the layered-PDF exporter, round-tripped |
| `npm run test:history` | undo/redo coalescing and IndexedDB autosave |
| `npm run perf` | interactive performance — see [`PERF.md`](PERF.md) for the methodology |
| `npm run dxf-check` | parse an exported DXF back and check the layer split |

The app boots on `?sample=1`; add `?preset=<id>` to choose the styling it opens
with (`original` = the plan exactly as the PDF draws it), `?page=<n>` for a
sheet of a multi-page file, and `?fresh=1` to ignore the saved session.
Press `?` in the app for the keyboard shortcuts.

**[`CONTRACTS.md`](CONTRACTS.md)** is the module map: who owns what, the exact
interfaces (normative copy in `src/types.ts`), and the verified facts about the
sample plan. `samples/STYLE-NOTE.md` — local only, with the rest of `samples/` —
is authoritative on the visual target: a light sage-on-white presentation
render, not a dark one.

## The five directories

| directory | what lives there |
| --- | --- |
| `src/core` | PDF extraction — pdf.js in a worker, optional-content attribution, the `PathData` encoding, project defaults. Byte-exact against an independent tokenizer run over the raw content stream (47,807 paths, 144 text runs, 6 images, 631 optional-content blocks, all 11 layers attributed). |
| `src/engine` | The renderer: pass planning, painting, effects, blur, clip, the post grade, tiling and the streaming PNG encoder. |
| `src/assets` | Procedural textures, tree sprites, noise, and imported (user-supplied) assets. |
| `src/ui` | The panel — top bar, layer list, inspector, viewport, store, history, presets, session persistence. |
| `src/export` | The two non-PNG exporters: a layered PDF (`pdfExport.ts`, pdf-lib, lazily imported) and a layered DXF (`dxfExport.ts` + `dxfWriter.ts`). |

`src/main.ts` wires them together: it creates the panel, loads a PDF, and
services the panel's render and export callbacks. It is the only module that
knows about all five.

## Deploy to GitHub Pages

The app is fully static (Vite build, pdf.js worker, IndexedDB) and uses a relative `base: './'`, so it runs from any sub-path. `.github/workflows/pages.yml` builds on every push to `main` and deploys `dist/` with `actions/deploy-pages`. In the repo settings set **Pages → Source: GitHub Actions** once.

The sample plan (`samples/`) is not part of the public repository, so `?sample=1` falls back to the empty state online — its 404 for the absent sample is the one console error a working deployment still shows. Open any layered PDF with the file picker to use it. Keep your own `samples/tloris.pdf` locally for `npm run screenshot` and the tests.
