import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    // The app's `@/` alias, so tests can import modules from the root src/.
    alias: [{ find: /^@\//, replacement: fileURLToPath(new URL('../../src/', import.meta.url)) }],
  },
  test: {
    environment: 'node',
    include: ['test/unit/**/*.test.js'],
    restoreMocks: true,
  },
})
