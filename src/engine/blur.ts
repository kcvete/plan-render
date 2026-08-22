/**
 * Gaussian blur — the primitive every effect is built on (edge feather, inner
 * shadow, drop shadow, the soft blob under a tree sprite).
 *
 * Two interchangeable backends:
 *
 *  * **WebGL2** (preferred). A separable two-pass gaussian with linear-sampling
 *    tap pairs, and progressive downsampling for large sigmas, so an 80-px blur
 *    over an 8192² export tile stays a handful of milliseconds instead of the
 *    seconds `ctx.filter` costs at that size.
 *  * **Canvas2D** fallback. `ctx.filter = 'blur(σpx)'` where available (CSS blur
 *    is defined as a gaussian with stdDeviation = σ, so the two backends agree),
 *    and a triple box blur over `ImageData` on engines without `ctx.filter`.
 *
 * Both treat everything outside the source rectangle as transparent black,
 * which is what makes tiled export seam-free as long as the tile carries enough
 * padding (see `tiles.ts`).
 */

import {
  type AnyCanvas,
  type Ctx2D,
  createCanvas,
  get2d,
  resetCtx,
  resizeCanvas,
  supportsCtxFilter,
} from './canvas';

/** Uniform array length in the blur shader; caps the taps per pass. */
const MAX_TAPS = 40;
/** Sigma above which we blur at a reduced resolution. */
const MAX_SIGMA_PER_LEVEL = 18;
/** Below this the blur is a no-op. */
export const MIN_SIGMA = 0.05;

/** What the blur can take as input. Both backends accept exactly these. */
export type BlurSource = AnyCanvas | ImageBitmap;

export interface BlurBackend {
  readonly kind: 'webgl2' | 'canvas2d';
  /**
   * Blur `src` (which must be `w × h`) by `sigmaPx` and replace the contents of
   * `dst` with the result, drawn at the origin. `dst` is cleared first.
   */
  blurInto(dst: Ctx2D, src: BlurSource, w: number, h: number, sigmaPx: number): void;
  dispose(): void;
}

/* ------------------------------------------------------------------ */
/* Kernel                                                              */
/* ------------------------------------------------------------------ */

interface Kernel {
  /** `offsets[0]` is always 0 (the centre tap). */
  offsets: Float32Array;
  /** Already normalised, including the ×2 for the mirrored taps. */
  weights: Float32Array;
  taps: number;
}

const kernelCache = new Map<number, Kernel>();

/** Discrete gaussian collapsed into linear-sampling pairs. */
export function gaussianKernel(sigma: number): Kernel {
  const key = Math.round(sigma * 100);
  const cached = kernelCache.get(key);
  if (cached) return cached;

  const radius = Math.max(1, Math.ceil(sigma * 3));
  const g = new Float64Array(radius + 1);
  for (let i = 0; i <= radius; i++) g[i] = Math.exp(-(i * i) / (2 * sigma * sigma));

  const offsets: number[] = [0];
  const weights: number[] = [g[0]];
  let i = 1;
  while (i <= radius && offsets.length < MAX_TAPS) {
    if (i + 1 <= radius) {
      const w = g[i] + g[i + 1];
      offsets.push((i * g[i] + (i + 1) * g[i + 1]) / w);
      weights.push(w);
      i += 2;
    } else {
      offsets.push(i);
      weights.push(g[i]);
      i += 1;
    }
  }

  let total = weights[0];
  for (let k = 1; k < weights.length; k++) total += weights[k] * 2;
  for (let k = 0; k < weights.length; k++) weights[k] /= total;

  const kernel: Kernel = {
    offsets: new Float32Array(offsets),
    weights: new Float32Array(weights),
    taps: offsets.length,
  };
  kernelCache.set(key, kernel);
  return kernel;
}

/* ------------------------------------------------------------------ */
/* WebGL2 backend                                                      */
/* ------------------------------------------------------------------ */

/**
 * Fullscreen triangle; no attribute buffers needed.
 *
 * `uFlipY` exists because GL and Canvas2D disagree about which way is up.
 * A texture uploaded from a canvas with `UNPACK_FLIP_Y_WEBGL = false` has the
 * canvas's *top* row at `v = 0`, but NDC `y = -1` is the *bottom* of the
 * drawing buffer — so rendering a pass straight to the default framebuffer
 * mirrors the image vertically, and drawing that back into a 2D canvas keeps
 * the mirroring. Intermediate FBO passes are self-consistent (`+1`); only the
 * pass that lands on the canvas flips (`-1`).
 */
const VERT_SRC = `#version 300 es
uniform float uFlipY;
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = p;
  gl_Position = vec4(p.x * 2.0 - 1.0, (p.y * 2.0 - 1.0) * uFlipY, 0.0, 1.0);
}`;

const BLUR_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uStep;              // one texel along the blur axis, in uv units
uniform int uTaps;
uniform float uOffset[${MAX_TAPS}];
uniform float uWeight[${MAX_TAPS}];
out vec4 fragColor;

vec4 tap(vec2 uv) {
  // Outside the source is transparent black, not clamped edge colour.
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec4(0.0);
  return texture(uTex, uv);
}

void main() {
  vec4 sum = tap(vUv) * uWeight[0];
  for (int i = 1; i < ${MAX_TAPS}; i++) {
    if (i >= uTaps) break;
    vec2 d = uStep * uOffset[i];
    sum += tap(vUv + d) * uWeight[i];
    sum += tap(vUv - d) * uWeight[i];
  }
  fragColor = sum;
}`;

const BLIT_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
out vec4 fragColor;
void main() { fragColor = texture(uTex, vUv); }`;

interface Target {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  w: number;
  h: number;
}

/**
 * `HTMLCanvasElement` fires `webglcontextlost`/`webglcontextrestored`;
 * `OffscreenCanvas` is specified to fire `contextlost`/`contextrestored`
 * (Chromium currently fires the `webgl*` names there too). Listening for both
 * names on both canvas kinds costs nothing and misses neither.
 */
const LOST_EVENTS = ['webglcontextlost', 'contextlost'] as const;
const RESTORED_EVENTS = ['webglcontextrestored', 'contextrestored'] as const;

class WebGLBlur implements BlurBackend {
  private readonly canvas: AnyCanvas;
  private readonly gl: WebGL2RenderingContext;
  private blurProgram: WebGLProgram;
  private blitProgram: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private srcTex: WebGLTexture;
  private targets: Target[] = [];
  private lost = false;
  /**
   * Stand-in used while the GL context is gone. A lost context turns every
   * `gl.*` call into a no-op, so without this the blur would silently return a
   * blank buffer — and a blank blur fed through `destination-in` erases the
   * whole layer (see `effects.ts`). Created on demand, kept afterwards.
   */
  private fallback: Canvas2DBlur | null = null;
  private warned = false;

  constructor(canvas: AnyCanvas, gl: WebGL2RenderingContext) {
    this.canvas = canvas;
    this.gl = gl;
    this.blurProgram = linkProgram(gl, VERT_SRC, BLUR_FRAG_SRC);
    this.blitProgram = linkProgram(gl, VERT_SRC, BLIT_FRAG_SRC);
    const vao = gl.createVertexArray();
    if (!vao) throw new Error('webgl2: createVertexArray failed');
    this.vao = vao;
    const tex = gl.createTexture();
    if (!tex) throw new Error('webgl2: createTexture failed');
    this.srcTex = tex;

    const target = canvas as unknown as EventTarget;
    if (typeof target.addEventListener === 'function') {
      for (const name of LOST_EVENTS) {
        target.addEventListener(name, (ev: Event) => {
          // Without `preventDefault()` the browser never fires `*restored`.
          ev.preventDefault();
          this.onLost();
        });
      }
      for (const name of RESTORED_EVENTS) {
        target.addEventListener(name, () => this.onRestored());
      }
    }
  }

  /** `'canvas2d'` while the GL context is gone — diagnostics reflect reality. */
  get kind(): 'webgl2' | 'canvas2d' {
    return this.contextLost ? 'canvas2d' : 'webgl2';
  }

  get contextLost(): boolean {
    return this.lost || this.gl.isContextLost();
  }

  private onLost(): void {
    if (this.lost) return;
    this.lost = true;
    this.targets = [];
    if (!this.warned) {
      this.warned = true;
      console.warn('plan-render: WebGL2 context lost — blurring on Canvas2D until it is restored');
    }
  }

  private onRestored(): void {
    if (!this.lost) return;
    const gl = this.gl;
    if (gl.isContextLost()) return;
    try {
      this.blurProgram = linkProgram(gl, VERT_SRC, BLUR_FRAG_SRC);
      this.blitProgram = linkProgram(gl, VERT_SRC, BLIT_FRAG_SRC);
      const vao = gl.createVertexArray();
      const tex = gl.createTexture();
      if (!vao || !tex) throw new Error('webgl2: reallocation failed');
      this.vao = vao;
      this.srcTex = tex;
      this.targets = [];
      this.lost = false;
      this.warned = false;
    } catch (err) {
      // Stay on the Canvas2D fallback rather than render blank layers.
      console.warn('plan-render: WebGL2 context restore failed, staying on Canvas2D', err);
    }
  }

  private canvas2d(): Canvas2DBlur {
    return (this.fallback ??= new Canvas2DBlur());
  }

  blurInto(dst: Ctx2D, src: BlurSource, w: number, h: number, sigmaPx: number): void {
    // A lost context silently no-ops every GL call, so this check is the only
    // thing between a GPU reset and every feathered layer disappearing.
    if (this.contextLost) {
      this.canvas2d().blurInto(dst, src, w, h, sigmaPx);
      return;
    }
    try {
      this.blurGl(dst, src, w, h, sigmaPx);
    } catch (err) {
      if (!this.gl.isContextLost()) throw err;
      this.onLost();
      this.canvas2d().blurInto(dst, src, w, h, sigmaPx);
    }
  }

  private blurGl(dst: Ctx2D, src: BlurSource, w: number, h: number, sigmaPx: number): void {
    const gl = this.gl;
    resizeGlCanvas(this.canvas, w, h);
    gl.viewport(0, 0, w, h);

    // Pick a working resolution so no single pass needs an oversized kernel.
    let level = 1;
    while (sigmaPx / level > MAX_SIGMA_PER_LEVEL && level < 8) level *= 2;
    const lw = Math.max(1, Math.round(w / level));
    const lh = Math.max(1, Math.round(h / level));
    const sigma = sigmaPx / level;
    const kernel = gaussianKernel(sigma);

    gl.bindVertexArray(this.vao);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    // Blur premultiplied values — blurring straight alpha produces dark halos.
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    setTexParams(gl);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);

    const a = this.target(0, lw, lh);
    const b = this.target(1, lw, lh);

    // Optional downsample (linear minification averages 2×2 blocks per step).
    let source: WebGLTexture = this.srcTex;
    if (level > 1) {
      gl.useProgram(this.blitProgram);
      gl.bindFramebuffer(gl.FRAMEBUFFER, a.fbo);
      gl.viewport(0, 0, lw, lh);
      gl.uniform1i(gl.getUniformLocation(this.blitProgram, 'uTex'), 0);
      gl.uniform1f(gl.getUniformLocation(this.blitProgram, 'uFlipY'), 1);
      gl.bindTexture(gl.TEXTURE_2D, source);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      source = a.tex;
    }

    gl.useProgram(this.blurProgram);
    const uTex = gl.getUniformLocation(this.blurProgram, 'uTex');
    const uStep = gl.getUniformLocation(this.blurProgram, 'uStep');
    const uTaps = gl.getUniformLocation(this.blurProgram, 'uTaps');
    const uOffset = gl.getUniformLocation(this.blurProgram, 'uOffset');
    const uWeight = gl.getUniformLocation(this.blurProgram, 'uWeight');
    const uFlipY = gl.getUniformLocation(this.blurProgram, 'uFlipY');
    gl.uniform1i(uTex, 0);
    gl.uniform1i(uTaps, kernel.taps);
    gl.uniform1fv(uOffset, padTo(kernel.offsets));
    gl.uniform1fv(uWeight, padTo(kernel.weights));

    // Pass 1 — horizontal, at working resolution.
    const horizontal = level > 1 ? b : a;
    gl.bindFramebuffer(gl.FRAMEBUFFER, horizontal.fbo);
    gl.viewport(0, 0, lw, lh);
    gl.uniform1f(uFlipY, 1);
    gl.uniform2f(uStep, 1 / lw, 0);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Pass 2 — vertical, straight into the canvas at full resolution
    // (linear magnification undoes the downsample).
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(uFlipY, -1);
    gl.uniform2f(uStep, 0, 1 / lh);
    gl.bindTexture(gl.TEXTURE_2D, horizontal.tex);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindVertexArray(null);
    gl.flush();

    // The context can go away *during* the passes above; the drawing buffer is
    // then blank and copying it would erase the layer.
    if (gl.isContextLost()) {
      this.onLost();
      this.canvas2d().blurInto(dst, src, w, h, sigmaPx);
      return;
    }

    resetCtx(dst);
    dst.clearRect(0, 0, w, h);
    dst.drawImage(this.canvas, 0, 0);
  }

  private target(slot: number, w: number, h: number): Target {
    const gl = this.gl;
    const existing = this.targets[slot];
    if (existing && existing.w === w && existing.h === h) return existing;
    if (existing) {
      gl.deleteFramebuffer(existing.fbo);
      gl.deleteTexture(existing.tex);
    }
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) throw new Error('webgl2: framebuffer allocation failed');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    setTexParams(gl);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const t: Target = { fbo, tex, w, h };
    this.targets[slot] = t;
    return t;
  }

  dispose(): void {
    this.fallback?.dispose();
    this.fallback = null;
    const gl = this.gl;
    if (gl.isContextLost()) return;
    for (const t of this.targets) {
      gl.deleteFramebuffer(t.fbo);
      gl.deleteTexture(t.tex);
    }
    this.targets = [];
    gl.deleteTexture(this.srcTex);
    gl.deleteProgram(this.blurProgram);
    gl.deleteProgram(this.blitProgram);
    gl.deleteVertexArray(this.vao);
    resizeGlCanvas(this.canvas, 1, 1);
  }
}

function padTo(values: Float32Array): Float32Array {
  if (values.length === MAX_TAPS) return values;
  const out = new Float32Array(MAX_TAPS);
  out.set(values.subarray(0, MAX_TAPS));
  return out;
}

function setTexParams(gl: WebGL2RenderingContext): void {
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

function resizeGlCanvas(canvas: AnyCanvas, w: number, h: number): void {
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('webgl2: createShader failed');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? 'unknown error';
    gl.deleteShader(shader);
    throw new Error(`webgl2: shader compile failed — ${log}`);
  }
  return shader;
}

function linkProgram(gl: WebGL2RenderingContext, vert: string, frag: string): WebGLProgram {
  const vs = compile(gl, gl.VERTEX_SHADER, vert);
  const fs = compile(gl, gl.FRAGMENT_SHADER, frag);
  const program = gl.createProgram();
  if (!program) throw new Error('webgl2: createProgram failed');
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? 'unknown error';
    gl.deleteProgram(program);
    throw new Error(`webgl2: program link failed — ${log}`);
  }
  return program;
}

/* ------------------------------------------------------------------ */
/* Canvas2D backend                                                    */
/* ------------------------------------------------------------------ */

class Canvas2DBlur implements BlurBackend {
  readonly kind = 'canvas2d' as const;
  private readonly useFilter = supportsCtxFilter();
  private scratch: AnyCanvas | null = null;

  blurInto(dst: Ctx2D, src: BlurSource, w: number, h: number, sigmaPx: number): void {
    resetCtx(dst);
    dst.clearRect(0, 0, w, h);
    if (this.useFilter) {
      dst.filter = `blur(${sigmaPx}px)`;
      dst.drawImage(src, 0, 0);
      dst.filter = 'none';
      return;
    }
    // No ctx.filter: three box passes approximate a gaussian well (CLT).
    const scratch = (this.scratch ??= createCanvas(w, h));
    resizeCanvas(scratch, w, h);
    const sctx = get2d(scratch, { willReadFrequently: true });
    sctx.drawImage(src, 0, 0);
    const image = sctx.getImageData(0, 0, w, h);
    boxBlurRgba(image, sigmaPx);
    dst.putImageData(image, 0, 0);
  }

  dispose(): void {
    if (this.scratch) resizeCanvas(this.scratch, 1, 1);
    this.scratch = null;
  }
}

/** In-place triple box blur approximating a gaussian of the given sigma. */
export function boxBlurRgba(image: ImageData, sigma: number): void {
  if (sigma < MIN_SIGMA) return;
  // Box sizes per Wojciech Jarosz's "Fast Image Convolutions".
  const n = 3;
  const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl -= 1;
  const wu = wl + 2;
  const mIdeal = (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
  const m = Math.round(mIdeal);
  const sizes = [0, 1, 2].map((i) => (i < m ? wl : wu));

  const { width, height, data } = image;
  const tmp = new Float32Array(width * height * 4);
  const buf = new Float32Array(width * height * 4);
  for (let i = 0; i < data.length; i++) buf[i] = data[i];

  for (const size of sizes) {
    const r = Math.max(0, (size - 1) >> 1);
    if (r === 0) continue;
    boxPass(buf, tmp, width, height, r, true);
    boxPass(tmp, buf, width, height, r, false);
  }
  for (let i = 0; i < data.length; i++) data[i] = buf[i];
}

function boxPass(
  src: Float32Array,
  dst: Float32Array,
  width: number,
  height: number,
  radius: number,
  horizontal: boolean,
): void {
  const outer = horizontal ? height : width;
  const inner = horizontal ? width : height;
  const step = horizontal ? 4 : width * 4;
  const lineStep = horizontal ? width * 4 : 4;
  const window = radius * 2 + 1;
  for (let o = 0; o < outer; o++) {
    const base = o * lineStep;
    for (let c = 0; c < 4; c++) {
      let sum = 0;
      for (let i = -radius; i <= radius; i++) {
        if (i >= 0 && i < inner) sum += src[base + i * step + c];
      }
      for (let i = 0; i < inner; i++) {
        dst[base + i * step + c] = sum / window;
        const add = i + radius + 1;
        const drop = i - radius;
        if (add < inner) sum += src[base + add * step + c];
        if (drop >= 0) sum -= src[base + drop * step + c];
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Factory                                                             */
/* ------------------------------------------------------------------ */

export function createBlurBackend(preferWebGL = true): BlurBackend {
  if (preferWebGL) {
    try {
      const canvas = createCanvas(16, 16);
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      }) as WebGL2RenderingContext | null;
      if (gl && !gl.isContextLost()) return new WebGLBlur(canvas, gl);
    } catch (err) {
      console.warn('plan-render: WebGL2 blur unavailable, falling back to Canvas2D', err);
    }
  }
  return new Canvas2DBlur();
}
