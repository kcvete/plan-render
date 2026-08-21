/**
 * A streaming PNG encoder.
 *
 * `canvas.toBlob()` needs the entire image in one canvas, and 200 dpi of the
 * sample page (9361 × 6622) is past what a browser will allocate. This encoder
 * takes the image a **band of rows at a time**, so the peak allocation is one
 * band (a few tens of MB) instead of a 248 MB canvas.
 *
 * Mechanics: PNG's IDAT payload is a zlib stream, which is exactly what
 * `CompressionStream('deflate')` produces, so bands are filtered and pushed
 * straight into it. Rows use filter type 2 (Up) — cheap, and much better than
 * None on the smooth washes a plan render is mostly made of. The filter is
 * applied bottom-up so each row still sees its predecessor's raw bytes.
 */

const SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, seed = 0xffffffff): number {
  let c = seed;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, false);
  return out;
}

const ASCII = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function chunk(type: string, data: Uint8Array): Uint8Array[] {
  const typeBytes = ASCII(type);
  const crc = crc32(data, crc32(typeBytes)) ^ 0xffffffff;
  return [u32(data.length), typeBytes, data, u32(crc >>> 0)];
}

function ihdr(width: number, height: number): Uint8Array[] {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width, false);
  view.setUint32(4, height, false);
  data[8] = 8; // bit depth
  data[9] = 6; // colour type: RGBA
  data[10] = 0; // deflate
  data[11] = 0; // adaptive filtering
  data[12] = 0; // no interlace
  return chunk('IHDR', data);
}

export function supportsStreamingPng(): boolean {
  return typeof CompressionStream !== 'undefined';
}

/** Fills one band of rows. Return value must be `width * height * 4` RGBA. */
export type BandProducer = (
  bandIndex: number,
  y: number,
  height: number,
) => Promise<Uint8ClampedArray | Uint8Array>;

export interface StreamPngOptions {
  width: number;
  height: number;
  bandHeight: number;
  produce: BandProducer;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

/**
 * Encode an image whose pixels are produced band by band.
 *
 * The band buffer handed back by `produce` is filtered **in place**, so the
 * caller must not reuse it after awaiting the next band — which is exactly how
 * `export.ts` uses it (one scratch buffer, refilled each band).
 */
export async function encodePngStreaming(options: StreamPngOptions): Promise<Blob> {
  const { width, height, bandHeight, produce } = options;
  if (!supportsStreamingPng()) {
    throw new Error('plan-render: CompressionStream is unavailable; cannot stream a PNG');
  }

  const stride = width * 4;
  const compressor = new CompressionStream('deflate');
  const writer = compressor.writable.getWriter();

  // Collect the zlib stream and CRC it as it arrives, so the IDAT chunk can be
  // assembled without ever concatenating the whole payload into one buffer.
  const idatParts: Uint8Array[] = [];
  let idatLength = 0;
  let idatCrc = crc32(ASCII('IDAT'));
  const draining = (async () => {
    const reader = compressor.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      idatParts.push(value);
      idatLength += value.length;
      idatCrc = crc32(value, idatCrc);
    }
  })();

  let prevRow = new Uint8Array(stride);
  const bands = Math.ceil(height / bandHeight);
  const filtered = new Uint8Array(Math.min(bandHeight, height) * (stride + 1));

  for (let band = 0; band < bands; band++) {
    if (options.signal?.aborted) {
      await writer.abort(new DOMException('export aborted', 'AbortError'));
      throw new DOMException('export aborted', 'AbortError');
    }
    const y = band * bandHeight;
    const h = Math.min(bandHeight, height - y);
    const raw = await produce(band, y, h);
    if (raw.length < h * stride) {
      throw new Error(`plan-render: band ${band} returned ${raw.length} bytes, expected ${h * stride}`);
    }

    const out = filtered.subarray(0, h * (stride + 1));
    const lastRaw = raw.slice((h - 1) * stride, h * stride);

    // Bottom-up so row r-1 is still unfiltered when row r needs it.
    for (let r = h - 1; r >= 0; r--) {
      const src = r * stride;
      const dst = r * (stride + 1);
      out[dst] = 2; // filter: Up
      if (r > 0) {
        const prior = src - stride;
        for (let i = 0; i < stride; i++) out[dst + 1 + i] = (raw[src + i] - raw[prior + i]) & 0xff;
      } else {
        for (let i = 0; i < stride; i++) out[dst + 1 + i] = (raw[src + i] - prevRow[i]) & 0xff;
      }
    }
    prevRow = new Uint8Array(lastRaw);

    await writer.write(out.slice());
    options.onProgress?.((band + 1) / bands);
  }

  await writer.close();
  await draining;

  const parts: unknown[] = [
    SIGNATURE,
    ...ihdr(width, height),
    u32(idatLength),
    ASCII('IDAT'),
    ...idatParts,
    u32((idatCrc ^ 0xffffffff) >>> 0),
    ...chunk('IEND', new Uint8Array(0)),
  ];
  return new Blob(parts as BlobPart[], { type: 'image/png' });
}
