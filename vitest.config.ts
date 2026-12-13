import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Each test file gets a fresh module registry, so module-level SDK clients never leak between files.
    isolate: true,
    env: {
      AWS_REGION: 'eu-north-1',
      POWERTOOLS_LOG_LEVEL: 'SILENT',
      CUSTOMERS_TABLE: 'Customers',
      PRODUCTS_TABLE: 'Products',
      ORDERS_TABLE: 'Orders',
    },
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'scripts/lib/**/*.ts'],
      reporter: ['text-summary', 'text'],
    },
  },
});
