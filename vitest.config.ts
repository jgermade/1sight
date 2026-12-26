import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    testTimeout: 30_000,
    // One second, which is the default, is short for a machine that builds and runs many browsers.
    expect: { poll: { timeout: 5_000 } },
    include: ['packages/*/test/**/*.test.ts', 'tests/**/*.test.ts'],
  },
})
