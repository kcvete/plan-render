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

| command | what it does |
| --- | --- |
| `npm run dev` | dev server (copies pdf.js font/cmap data first) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | typecheck + production build |
| `npm run dump-layers` | per-layer item counts and colours for `samples/tloris.pdf` |
| `npm run screenshot` | boots vite + chromium, writes `out/demo.png` |
| `npm run test:engine` | engine assertions (paint, tiling, effects, 200 dpi export) |
| `npm run test:ui` | shortcuts, the Original preset, label placement, multi-page → `out/port/` |
| `npm run tile-blur` | tiled vs single-canvas delta at 200 dpi → `out/tile-blur/` |

The app boots on `?sample=1`; add `?preset=<id>` to choose the styling it opens
with (`original` = the plan exactly as the PDF draws it), `?page=<n>` for a
sheet of a multi-page file, and `?fresh=1` to ignore the saved session.
Press `?` in the app for the keyboard shortcuts.

**[`CONTRACTS.md`](CONTRACTS.md)** is the module map: who owns what, the exact
interfaces (normative copy in `src/types.ts`), and the verified facts about the
sample plan. **[`samples/STYLE-NOTE.md`](samples/STYLE-NOTE.md)** is authoritative
on the visual target — a light sage-on-white presentation render, not a dark one.

## Status

`src/core/*` is done and verified — PDF extraction is byte-exact against an
independent tokenizer run over the raw content stream (47,807 paths, 144 text
runs, 6 images, 631 optional-content blocks, all 11 layers attributed).
`src/engine`, `src/ui` and `src/assets` are being built in parallel;
`src/main.ts` is a wiring stub that currently paints the raw vector art via
`src/devPreview.ts`.

## Deploy to GitHub Pages

The app is fully static (Vite build, pdf.js worker, IndexedDB) and uses a relative `base: './'`, so it runs from any sub-path. `.github/workflows/pages.yml` builds on every push to `main` and deploys `dist/` with `actions/deploy-pages`. In the repo settings set **Pages → Source: GitHub Actions** once.

The sample plan (`samples/`) is not part of the public repository; `?sample=1` falls back to the empty state online. Keep your own `samples/tloris.pdf` locally for `npm run screenshot` and the tests.
