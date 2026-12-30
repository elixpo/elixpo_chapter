import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

const srcRoot = fileURLToPath(new URL('../../src', import.meta.url))

export default defineConfig({
  define: {
    'process.env': JSON.stringify({}),
  },
  esbuild: {
    jsx: 'automatic',
  },
  optimizeDeps: {
    include: ['react', 'react-dom', 'react/jsx-dev-runtime', 'zustand', 'lz-string'],
  },
  resolve: {
    alias: {
      '@': srcRoot,
    },
    dedupe: ['react', 'react-dom', 'zustand'],
  },
  test: {
    include: ['test/browser/**/*.test.jsx'],
    browser: {
      enabled: true,
      provider: 'playwright',
      headless: true,
      instances: [
        {
          browser: 'chromium',
        },
      ],
    },
  },
})