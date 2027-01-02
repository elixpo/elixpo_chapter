import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    {
      name: 'strip-shebang',
      transform(code) {
        if (code.startsWith('#!')) {
          return { code: code.replace(/^#![^\r\n]*/, ''), map: null }
        }
      },
    },
  ],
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
