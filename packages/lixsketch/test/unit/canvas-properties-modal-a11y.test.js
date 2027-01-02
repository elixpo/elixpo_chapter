import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const MODAL_FILES = [
  resolve(__dirname, '../../../../src/components/modals/CanvasPropertiesModal.jsx'),
  resolve(__dirname, '../../src/react/components/modals/CanvasPropertiesModal.jsx'),
]

function fileLabel(filePath) {
  return filePath.split(/[\\/]/).slice(-4).join('/')
}

describe.each(MODAL_FILES.map((filePath) => [fileLabel(filePath), filePath]))(
  '%s accessibility wiring',
  (_label, filePath) => {
    const source = readFileSync(filePath, 'utf8')

    it('exposes dialog semantics linked to the modal heading', () => {
      expect(source).toContain('role="dialog"')
      expect(source).toContain('aria-modal="true"')
      expect(source).toContain('aria-labelledby="canvas-properties-title"')
      expect(source).toContain('id="canvas-properties-title"')
    })

    it('moves focus to the close button on open and restores previous focus on close', () => {
      expect(source).toContain('previousFocusRef.current = document.activeElement')
      expect(source).toContain('closeButtonRef.current?.focus()')
      expect(source).toContain('previousFocusRef.current.focus()')
    })

    it('labels the layout mode toggle group and exposes pressed state', () => {
      expect(source).toContain('role="group"')
      expect(source).toContain('aria-label="Layout mode"')
      expect(source).toContain('aria-pressed={active}')
    })

    it('hides decorative icons and status dots from assistive technology', () => {
      expect(source).toContain('<i className={`bx ${icon} text-sm ${color || \'text-text-muted\'}`} aria-hidden="true" />')
      expect(source).toContain('<i className="bx bx-info-circle text-lg text-accent-blue" aria-hidden="true" />')
      expect(source).toContain('<i className="bx bx-x text-xl" aria-hidden="true" />')
      expect(source).toContain('<i className={`bx ${m.icon} text-[11px]`} aria-hidden="true" />')
      expect(source).toContain('<span aria-hidden="true" className="w-2 h-2 rounded-full bg-green-400 animate-pulse" />')
    })

    it('sets explicit type="button" on all buttons', () => {
      const buttonOpenings = source.match(/<button\b/g) || []
      const typedButtons = source.match(/<button\b[\s\S]*?type="button"/g) || []
      expect(typedButtons.length).toBe(buttonOpenings.length)
    })
  }
)
