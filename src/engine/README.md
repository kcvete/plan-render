# src/engine — render pipeline

Owner: **engine agent**. Contract: [`../../CONTRACTS.md#5-renderer-contract-srcengine`](../../CONTRACTS.md).

Expected exports:

```ts
export const createRenderer: CreateRenderer;  // (doc, {preferWebGL?}) => Promise<Renderer>
export const render: RenderFn;                // (doc, project, {dpi, viewport}) => Promise<RenderResult>
export const exportPng: ExportPng;            // (doc, project, opts) => Promise<Blob>
```

Types live in `src/types.ts`. Style defaults, paint order and preset merging live
in `src/core/project.ts` — use `paintOrder()` and `styleFor()` rather than
reading `project.styles` directly.
