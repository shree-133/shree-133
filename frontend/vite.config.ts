import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The build stamp is shown in the footer so a stale copy is easy to spot.
const stamp = new Date().toISOString();

export default defineConfig({
  // VITE_BASE lets the static build live under a sub-path (e.g. /singsync-ai/ on GitHub Pages)
  base: process.env.VITE_BASE || '/',
  plugins: [react()],
  define: {
    __BUILD_STAMP__: JSON.stringify(stamp),
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:8000', changeOrigin: true },
      '/ws': { target: 'ws://localhost:8000', ws: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
