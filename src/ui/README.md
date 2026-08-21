# src/ui — panel, controls, presets

Owner: **ui agent**. Contract: [`../../CONTRACTS.md#7-ui-contract-srcui`](../../CONTRACTS.md).

Expected exports:

```ts
// src/ui/panel.ts
export const createPanel: CreatePanel;   // (callbacks) => Panel

// src/ui/presets.ts
export const moody: Preset;              // see src/core/project.ts#Preset
export const presets: Record<string, Preset>;
```

Presets key on CAD **layer name**, not layer id; `applyPreset(doc, preset)` in
`src/core/project.ts` turns one into a concrete `Project`. Read
`CONTRACTS.md` §8 first — the sample plan's layer names do not mean what they
appear to mean.
