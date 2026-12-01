import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// `pnpm dev`: the console on :7310 talks to the orchestrator on :7300 (section 1).
const api = process.env.FACTORY_API_URL ?? 'http://127.0.0.1:7300';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 7310,
    proxy: { '/api': { target: api, changeOrigin: false }, '/health': api },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    rollupOptions: { output: { manualChunks: { markdown: ['react-markdown', 'remark-gfm'] } } },
  },
});
