# src/assets — procedural textures and sprites

Owner: **assets agent**. Contract: [`../../CONTRACTS.md#6-assets-contract-srcassets`](../../CONTRACTS.md).

Expected exports:

```ts
// src/assets/textures.ts
export const generateTexture: GenerateTexture;      // seamless, power-of-two, deterministic

// src/assets/sprites.ts
export const generateTreeSprites: GenerateTreeSprites;
```

Everything is generated in-process on a canvas — no network requests, no binary
assets committed. Same seed must always produce the same bytes.
