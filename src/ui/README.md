# src/ui — panel, controls, presets

Owner: **ui agent**. Contract: [`../../CONTRACTS.md#7-ui-contract-srcui`](../../CONTRACTS.md).

## Exports

```ts
// src/ui/panel.ts
export const createPanel: CreatePanel;        // (callbacks) => Panel   (the contract)
export function createPlanPanel(cb: PlanPanelCallbacks): PlanPanel;  // + extras

// src/ui/presets.ts
export const moody, blueprint, paper, flat, night: Preset;
export const presets: Record<string, Preset>;
export const presetOptions: readonly (readonly [id, label])[];

// src/ui/store.ts
export function createStore(opts?): Store;    // immutable Project edits + coalesced emit
```

`src/ui/index.ts` re-exports the lot.

## Wiring it up (integrator)

```ts
const panel = createPlanPanel({
  onProjectChange(project) { current = project; panel.invalidate(); },  // coalesced already
  onPresetImport(project) { current = project; },
  onExport(dpi) { void exportPng(doc, current, { dpi }); },
  onOpenFile(file) { return open(file); },        // panel does not parse PDFs
  onRender(req) {                                  // rAF on pan/zoom, ~110 ms after edits
    void renderer.renderTo(req.canvas, current, {
      dpi: req.dpi, viewport: req.viewport, preview: req.preview,
    });
  },
});
panel.mount(document.body);
panel.setDocument(doc);
panel.applyPresetById('moody');   // or panel.setProject(project)
```

`PlanPanel` adds `store`, `canvas`, `renderRequest()`, `invalidate()`,
`applyPresetById()`, `setStatus()`, `setBusy()`, `fit()` on top of the `Panel`
contract. Nothing was added to `src/types.ts`.

Optional: `setTextureThumbProvider()` (src/ui/textureThumbs.ts) swaps the built-in
approximate swatches in the texture dropdown for real previews rendered from
`src/assets/textures.ts`.

## Demo page

`npm run dev` then open `/src/ui/demo.html` — loads the sample plan and paints a
crude Canvas2D approximation (no textures/blur/shadows) so the shell is usable
before `src/engine` lands. `npm run ui-preview` screenshots it to `out/ui.png`.
`src/ui/demo.ts` is scaffolding; delete it once the engine is wired into
`src/main.ts`.

## Presets

Presets key on CAD **layer name**, not layer id; `applyPreset(doc, preset)` in
`src/core/project.ts` turns one into a concrete `Project`. Read `CONTRACTS.md` §8
first — the sample plan's layer names do not mean what they appear to mean, and
the header comment in `presets.ts` records the decisions the `moody` preset makes
about them (ground plane = `območje`, trees = `vegetacija`, hatch = `skica hatchi`).
