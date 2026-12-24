import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as appDialogFocus from '../../../../src/utils/dialogFocus.js'
import * as packageDialogFocus from '../../src/react/utils/dialogFocus.js'

const MODAL_FILES = [
  resolve(__dirname, '../../../../src/components/modals/ExportImageModal.jsx'),
  resolve(__dirname, '../../src/react/components/modals/ExportImageModal.jsx'),
]

const CANVAS_FILES = [
  resolve(__dirname, '../../../../src/components/canvas/SVGCanvas.jsx'),
  resolve(__dirname, '../../src/react/components/canvas/SVGCanvas.jsx'),
]

const DIALOG_FOCUS_MODULES = [
  ['app', appDialogFocus],
  ['package', packageDialogFocus],
]

function stubElement(attrs = {}, extra = {}) {
  let focusCalls = 0
  return {
    attrs,
    get focusCalls() {
      return focusCalls
    },
    getAttribute: (name) => attrs[name] ?? null,
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
    focus() {
      focusCalls += 1
    },
    ...extra,
  }
}

function stubDialog(children) {
  return { querySelectorAll: () => children }
}

function fileLabel(filePath) {
  return filePath.split(/[\\/]/).slice(-4).join('/')
}

describe.each(DIALOG_FOCUS_MODULES)('%s dialogFocus helpers', (_name, helpers) => {
  const { getFocusableElements, getTabFocusTarget, restoreFocus } = helpers

  it('ignores hidden, disabled, and aria-hidden elements', () => {
    const visible = stubElement()
    const hidden = stubElement({ hidden: '' })
    const disabled = stubElement({ disabled: '' })
    const ariaHidden = stubElement({ 'aria-hidden': 'true' })
    const ariaDisabled = stubElement({ 'aria-disabled': 'true' })
    const result = getFocusableElements(stubDialog([visible, hidden, disabled, ariaHidden, ariaDisabled]))
    expect(result).toHaveLength(1)
    expect(result[0]).toBe(visible)
  })

  it('wraps forward from the last element to the first', () => {
    const first = stubElement()
    const middle = stubElement()
    const last = stubElement()
    const dialog = stubDialog([first, middle, last])
    expect(getTabFocusTarget(dialog, last, false)).toBe(first)
    expect(getTabFocusTarget(dialog, middle, false)).toBeNull()
  })

  it('wraps backward from the first element to the last', () => {
    const first = stubElement()
    const middle = stubElement()
    const last = stubElement()
    const dialog = stubDialog([first, middle, last])
    expect(getTabFocusTarget(dialog, first, true)).toBe(last)
    expect(getTabFocusTarget(dialog, middle, true)).toBeNull()
  })

  it('pulls focus back into the dialog when the active element is outside', () => {
    const first = stubElement()
    const last = stubElement()
    const dialog = stubDialog([first, last])
    const outside = stubElement()
    expect(getTabFocusTarget(dialog, outside, false)).toBe(first)
    expect(getTabFocusTarget(dialog, outside, true)).toBe(last)
    expect(getTabFocusTarget(dialog, null, false)).toBe(first)
  })

  it('falls back to the dialog itself when it has no focusable children', () => {
    const dialog = stubDialog([])
    expect(getTabFocusTarget(dialog, null, false)).toBe(dialog)
  })

  it('restores focus to a connected opener', () => {
    const opener = stubElement({}, { isConnected: true })
    const fallback = stubElement()
    const doc = { querySelector: () => fallback }
    expect(restoreFocus(opener, doc)).toBe(opener)
    expect(opener.focusCalls).toBe(1)
    expect(fallback.focusCalls).toBe(0)
  })

  it('falls back to the canvas when the opener unmounted', () => {
    const opener = stubElement({}, { isConnected: false })
    const canvas = stubElement()
    const doc = { querySelector: (selector) => (selector === '#freehand-canvas' ? canvas : null) }
    expect(restoreFocus(opener, doc)).toBe(canvas)
    expect(canvas.focusCalls).toBe(1)
    expect(opener.focusCalls).toBe(0)
  })

  it('tries the remaining fallback targets when the canvas is absent', () => {
    const main = stubElement()
    const doc = { querySelector: (selector) => (selector === 'main' ? main : null) }
    expect(restoreFocus(null, doc)).toBe(main)
    expect(main.focusCalls).toBe(1)
  })
})

describe.each(MODAL_FILES.map((filePath) => [fileLabel(filePath), filePath]))(
  '%s accessibility wiring',
  (_label, filePath) => {
    const source = readFileSync(filePath, 'utf8')

    it('declares dialog semantics labelled by the heading', () => {
      expect(source).toContain('role="dialog"')
      expect(source).toContain('aria-modal="true"')
      expect(source).toContain('aria-labelledby="export-image-title"')
      expect(source).toContain('id="export-image-title"')
    })

    it('gives every button an explicit type="button"', () => {
      const buttons = source.match(/<button\b[^>]*>/g) ?? []
      expect(buttons.length).toBeGreaterThan(0)
      const missing = buttons.filter((tag) => !/type="button"/.test(tag))
      expect(missing).toEqual([])
    })

    it('traps Tab focus inside the dialog', () => {
      expect(source).toContain("event.key === 'Tab'")
      expect(source).toContain('getTabFocusTarget(dialogRef.current')
      expect(source).toContain('ref={dialogRef}')
    })

    it('stops Escape from reaching other global listeners', () => {
      expect(source).toContain('event.stopPropagation()')
    })

    it('restores focus through the shared fallback helper', () => {
      expect(source).toContain('restoreFocus(previous)')
    })

    it('exposes pressed state for background and scale options', () => {
      expect(source).toContain('aria-pressed={bgMode === opt.value}')
      expect(source).toContain('aria-pressed={scale === s}')
    })

    it('gives the close button an accessible name', () => {
      expect(source).toContain('aria-label="Close modal"')
    })
  }
)

describe.each(CANVAS_FILES.map((filePath) => [fileLabel(filePath), filePath]))(
  '%s fallback focus target',
  (_label, filePath) => {
    it('keeps the canvas programmatically focusable', () => {
      const source = readFileSync(filePath, 'utf8')
      expect(source).toContain('id="freehand-canvas"')
      expect(source).toContain('tabIndex={-1}')
    })
  }
)
