/**
 * Procedural-asset worker.
 *
 * `src/assets` synthesises textures and tree sprites in plain typed-array code
 * (DOM-free by design), but a 2048² tile is ~150 ms and a zoom that crosses a
 * texture-size bucket regenerates several at once — on the main thread that
 * was a ~1 s stall after every zoom. This worker runs the *same* generators,
 * so the pixels are identical, and hands back transferable `ImageBitmap`s.
 *
 * Protocol: `{ id, kind: 'texture', req }` → `{ id, bitmap }`,
 *           `{ id, kind: 'sprites', req }` → `{ id, sprites: [{canopy, shadow, radius}] }`,
 *           or `{ id, error }`.
 */
import { generateTreeSpriteData } from './assets/sprites';
import { generateTextureData } from './assets/textures';
import type { SpriteRequest, TextureRequest } from './types';

export type AssetWorkerRequest =
  | { id: number; kind: 'texture'; req: TextureRequest }
  | { id: number; kind: 'sprites'; req: SpriteRequest };

export type AssetWorkerResponse =
  | { id: number; bitmap: ImageBitmap }
  | { id: number; sprites: { canopy: ImageBitmap; shadow: ImageBitmap; radius: number }[] }
  | { id: number; error: string };

function bitmapOf(img: { width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> }) {
  return createImageBitmap(new ImageData(img.data, img.width, img.height));
}

// tsconfig carries both DOM and WebWorker libs, so `self` types as a Window;
// narrow to the two members a dedicated worker actually uses.
const scope = self as unknown as {
  postMessage(msg: AssetWorkerResponse, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<AssetWorkerRequest>) => void) | null;
};

scope.onmessage = async (ev: MessageEvent<AssetWorkerRequest>) => {
  const msg = ev.data;
  try {
    if (msg.kind === 'texture') {
      const bitmap = await bitmapOf(generateTextureData(msg.req));
      const out: AssetWorkerResponse = { id: msg.id, bitmap };
      scope.postMessage(out, [bitmap]);
    } else {
      const sprites = await Promise.all(
        generateTreeSpriteData(msg.req).map(async (s) => ({
          canopy: await bitmapOf(s.canopy),
          shadow: await bitmapOf(s.shadow),
          radius: s.radius,
        })),
      );
      const out: AssetWorkerResponse = { id: msg.id, sprites };
      scope.postMessage(out, sprites.flatMap((s) => [s.canopy, s.shadow]));
    }
  } catch (err) {
    const out: AssetWorkerResponse = { id: msg.id, error: String(err) };
    scope.postMessage(out);
  }
};
