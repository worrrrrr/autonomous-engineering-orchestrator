import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

const rootDir = fileURLToPath(new URL('.', import.meta.url));
const proxyTarget = process.env.AEO_PROXY_TARGET || 'http://127.0.0.1:8787';

const proxy = {
  target: proxyTarget,
  changeOrigin: false,
};

export default defineConfig({
  root: rootDir,
  base: process.env.BASE_PATH || '/',
  plugins: [svelte()],
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': proxy,
      '/healthz': proxy,
      '/readyz': proxy,
      '/metrics': proxy,
    },
  },
  preview: {
    port: 4173,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
  },
});
