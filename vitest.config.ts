import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // For the dashboard's .tsx tests.
  esbuild: { jsx: 'automatic' },
  resolve: {
    alias: {
      '@agent-relay/core/browser': fileURLToPath(new URL('./packages/core/src/browser.ts', import.meta.url)),
      '@agent-relay/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
    },
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['test/*.test.ts', 'packages/*/test/**/*.test.ts', 'packages/dashboard/test/**/*.test.tsx'],
          setupFiles: ['./test/setup.ts'],
        },
      },
      {
        // D36: the only tests that may start a process, and only local Git.
        extends: true,
        test: {
          name: 'git',
          include: ['test/git/**/*.test.ts'],
          setupFiles: ['./test/git/setup.ts'],
          // A full run starts many Git processes, which is slow on a busy Windows machine.
          testTimeout: 60_000,
        },
      },
    ],
  },
});
