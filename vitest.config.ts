import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Each test file gets a fresh module registry, so module-level SDK clients never leak between files.
    isolate: true,
  },
});
