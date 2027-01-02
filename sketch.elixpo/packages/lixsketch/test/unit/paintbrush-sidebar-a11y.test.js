import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const SIDEBAR_FILES = [
  resolve(__dirname, '../../../../src/components/sidebars/PaintbrushSidebar.jsx'),
  resolve(__dirname, '../../src/react/components/sidebars/PaintbrushSidebar.jsx'),
]

function fileLabel(filePath) {
  return filePath.split(/[\\/]/).slice(-4).join('/')
}

describe.each(SIDEBAR_FILES.map((filePath) => [fileLabel(filePath), filePath]))(
  '%s accessibility wiring',
  (_label, filePath) => {
    const source = readFileSync(filePath, 'utf8')

    it('announces stroke colour swatches with case-insensitive pressed state', () => {
      expect(source).toContain('selected?.toLowerCase() === c.toLowerCase()')
      expect(source).toContain('aria-label={`Stroke colour ${c}`}')
      expect(source).toContain('aria-pressed={isSelected}')
    })

    it('labels stroke width buttons, exposes pressed state, and hides decorative bars', () => {
      expect(source).toContain('aria-label={`Stroke width ${w}px`}')
      expect(source).toContain('aria-pressed={thickness === w}')
      expect(source).toContain('aria-hidden="true"')
    })

    it('exposes pressed state and hides decorative icons for taper and roughness buttons', () => {
      expect(source).toContain('aria-pressed={taper === t.v}')
      expect(source).toContain('aria-pressed={roughness === r.v}')
      expect(source).toContain('<i className={`bx ${t.i} text-sm`} aria-hidden="true" />')
      expect(source).toContain('<i className={`bx ${r.i} text-sm`} aria-hidden="true" />')
    })

    it('labels the opacity slider with aria-label and aria-valuetext', () => {
      expect(source).toContain('aria-label="Opacity"')
      expect(source).toContain('aria-valuetext={`${Math.round(opacity * 100)}%`}')
    })

    it('sets explicit type="button" on all option buttons', () => {
      const buttonOpenings = source.match(/<button\b/g) || []
      const typedButtons = source.match(/<button\b[\s\S]*?type="button"/g) || []
      expect(typedButtons.length).toBe(buttonOpenings.length)
    })
  }
)
