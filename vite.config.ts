import { defineConfig } from 'vite';

/**
 * pdf.js ships its worker as a separate ESM chunk. We let Vite resolve it via
 * `new Worker(new URL('pdfjs-dist/build/pdf.worker.mjs', import.meta.url), {type:'module'})`
 * (see src/core/pdfWorker.ts), which works in dev and in the production build,
 * so no manual copying of the worker into /public is required.
 */
export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks: {
          pdfjs: ['pdfjs-dist'],
        },
      },
    },
  },
  optimizeDeps: {
    // The worker is loaded through `new URL(...)`; excluding it from the dep
    // optimizer keeps the URL stable.
    exclude: ['pdfjs-dist/build/pdf.worker.mjs'],
  },
  worker: {
    format: 'es',
  },
  server: {
    fs: { allow: ['..'] },
  },
});
