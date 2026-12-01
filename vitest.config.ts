import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@agent-relay/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
    },
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['test/*.test.ts', 'packages/*/test/**/*.test.ts'],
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
