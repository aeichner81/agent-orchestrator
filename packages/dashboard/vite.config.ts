import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  resolve: {
    // Built from core's source, so the dashboard and the engine always share one reducer.
    alias: { '@agent-relay/core/browser': fileURLToPath(new URL('../core/src/browser.ts', import.meta.url)) },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
