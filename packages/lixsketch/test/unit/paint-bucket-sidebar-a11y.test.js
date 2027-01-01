import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const SIDEBAR_FILES = [
  resolve(__dirname, '../../../../src/components/sidebars/PaintBucketSidebar.jsx'),
  resolve(__dirname, '../../src/react/components/sidebars/PaintBucketSidebar.jsx'),
]

function fileLabel(filePath) {
  return filePath.split(/[\\/]/).slice(-4).join('/')
}

describe.each(SIDEBAR_FILES.map((filePath) => [fileLabel(filePath), filePath]))(
  '%s accessibility wiring',
  (_label, filePath) => {
    const source = readFileSync(filePath, 'utf8')

    it('announces fill colour swatches with Fill colour label and aria-pressed', () => {
      expect(source).toContain('aria-label={`Fill colour ${color}`}')
      expect(source).toContain('aria-pressed={fillColor === color}')
    })

    it('exposes pressed state on fill style buttons', () => {
      expect(source).toContain('aria-pressed={fillStyle === fill.value}')
    })

    it('hides the decorative dot inside fill style buttons from assistive technology', () => {
      expect(source).toContain('<span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />')
    })
  }
)
