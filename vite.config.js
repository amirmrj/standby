import { defineConfig } from 'vite';

// Static assets for the Worker. In `npm run dev`, /api goes to a local `wrangler dev` on :8787 if one is running.
export default defineConfig({
  build: { target: 'es2022', outDir: 'dist', assetsInlineLimit: 0, chunkSizeWarningLimit: 900 },
  server: { port: 5173, proxy: { '/api': { target: 'http://127.0.0.1:8787', changeOrigin: false } } },
  preview: { port: 4173 },
});
