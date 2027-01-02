import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { getImagePickerKeyAction } from '../../src/react/components/canvas/imageSourcePickerKey.js'
import { restoreFocus as appRestoreFocus } from '../../../../src/utils/dialogFocus.js'
import { restoreFocus as packageRestoreFocus } from '../../src/react/utils/dialogFocus.js'

const RESTORE_HELPERS = [
  ['app', appRestoreFocus],
  ['package', packageRestoreFocus],
]

const PICKER_FILES = [
  resolve(__dirname, '../../../../src/components/canvas/ImageSourcePicker.jsx'),
  resolve(__dirname, '../../src/react/components/canvas/ImageSourcePicker.jsx'),
]

const TOOLBAR_FILES = [
  resolve(__dirname, '../../../../src/components/toolbar/Toolbar.jsx'),
  resolve(__dirname, '../../src/react/components/Toolbar.jsx'),
]

function fileLabel(filePath) {
  return filePath.split(/[\\/]/).slice(-4).join('/')
}

describe('getImagePickerKeyAction', () => {
  it('triggers generate on plain G and Shift+G', () => {
    expect(getImagePickerKeyAction({ key: 'g' })).toBe('generate')
    expect(getImagePickerKeyAction({ key: 'G', shiftKey: true })).toBe('generate')
  })

  it('triggers upload on plain U and Shift+U', () => {
    expect(getImagePickerKeyAction({ key: 'u' })).toBe('upload')
    expect(getImagePickerKeyAction({ key: 'U', shiftKey: true })).toBe('upload')
  })

  it('does not intercept Ctrl, Cmd (Meta), or Alt modified G/U shortcuts', () => {
    const modifiedEvents = [
      { key: 'g', ctrlKey: true },
      { key: 'G', ctrlKey: true, shiftKey: true },
      { key: 'g', metaKey: true },
      { key: 'g', altKey: true },
      { key: 'u', ctrlKey: true },
      { key: 'U', ctrlKey: true, shiftKey: true },
      { key: 'u', metaKey: true },
      { key: 'u', altKey: true },
    ]
    for (const event of modifiedEvents) {
      expect(getImagePickerKeyAction(event)).toBeNull()
    }
  })

  it('classifies Escape, Tab, and Space only without Ctrl/Meta/Alt modifiers', () => {
    expect(getImagePickerKeyAction({ key: 'Escape' })).toBe('close')
    expect(getImagePickerKeyAction({ key: 'Escape', ctrlKey: true })).toBeNull()
    expect(getImagePickerKeyAction({ key: 'Tab' })).toBe('tab')
    expect(getImagePickerKeyAction({ key: 'Tab', shiftKey: true })).toBe('tab')
    expect(getImagePickerKeyAction({ key: 'Tab', ctrlKey: true })).toBeNull()
    expect(getImagePickerKeyAction({ key: ' ', code: 'Space' })).toBe('space')
    expect(getImagePickerKeyAction({ key: ' ', code: 'Space', ctrlKey: true })).toBeNull()
  })

  it('ignores composing, defaultPrevented, opening, and unrelated keys', () => {
    expect(getImagePickerKeyAction({ key: 'g', isComposing: true })).toBeNull()
    expect(getImagePickerKeyAction({ key: 'g', defaultPrevented: true })).toBeNull()
    expect(getImagePickerKeyAction({ key: '9' })).toBeNull()
    expect(getImagePickerKeyAction({ key: 'Enter' })).toBeNull()
    expect(getImagePickerKeyAction({ key: 'ArrowDown' })).toBeNull()
    expect(getImagePickerKeyAction({ key: 'ArrowUp' })).toBeNull()
  })
})

describe.each(RESTORE_HELPERS)('%s toolbar Image button focus restoration', (_name, restoreFocus) => {
  it('focuses the connected Image button when present', () => {
    let focusCalls = 0
    const imageBtn = { isConnected: true, focus: () => { focusCalls += 1 } }
    expect(restoreFocus(imageBtn, null)).toBe(imageBtn)
    expect(focusCalls).toBe(1)
  })

  it('fails safely when the toolbar Image button is missing', () => {
    const emptyDoc = { querySelector: () => null }
    expect(() => restoreFocus(null, emptyDoc)).not.toThrow()
    expect(restoreFocus(null, emptyDoc)).toBeNull()
  })
})

describe.each(PICKER_FILES.map((filePath) => [fileLabel(filePath), filePath]))(
  '%s accessibility and keyboard wiring',
  (_label, filePath) => {
    const source = readFileSync(filePath, 'utf8')

    it('declares menu semantics and accessible label', () => {
      expect(source).toContain('id="image-source-picker-menu"')
      expect(source).toContain('role="menu"')
      expect(source).toContain('aria-label="Image source"')
      expect(source.match(/role="menuitem"/g)).toHaveLength(2)
    })

    it('gives every button an explicit type="button"', () => {
      const buttons = source.match(/<button\b[\s\S]*?\n\s*>/g) ?? []
      expect(buttons).toHaveLength(2)
      const missing = buttons.filter((tag) => !/type="button"/.test(tag))
      expect(missing).toEqual([])
    })

    it('marks decorative icons aria-hidden="true"', () => {
      const svgTag = source.match(/<svg\b[^>]*>/)?.[0] ?? ''
      const uploadIconTag = source.match(/<i\b[^>]*bx-upload[^>]*>/)?.[0] ?? ''
      expect(svgTag).toContain('aria-hidden="true"')
      expect(uploadIconTag).toContain('aria-hidden="true"')
    })

    it('preserves option labels, 100 ms timeout, and Image button selector', () => {
      expect(source).toContain('Generate with AI')
      expect(source).toContain('Upload from device')
      expect(source).toContain('}, 100)')
      expect(source).toContain('button[title="Image (9)"]')
    })

    it('wires modifier-safe key helper, initial focus, arrow keys, Space, Tab, and Escape restoration', () => {
      expect(source).toContain('getImagePickerKeyAction(e)')
      expect(source).not.toContain("e.key === 'g'")
      expect(source).not.toContain("e.key === 'u'")
      expect(source).toContain('itemRefs.current[0]?.focus()')
      expect(source).toContain("e.key !== 'ArrowDown' && e.key !== 'ArrowUp'")
      expect(source).toContain("action === 'space'")
      expect(source).toContain("action === 'tab'")
      expect(source).toContain('restoreFocus(document.querySelector(\'button[title="Image (9)"]\'))')
    })
  }
)

describe('single image picker key helper source of truth', () => {
  it('imports the package helper in the app copy and does not duplicate it under src/', () => {
    const appSource = readFileSync(PICKER_FILES[0], 'utf8')
    expect(appSource).toContain('@elixpo/lixsketch/src/react/components/canvas/imageSourcePickerKey.js')
    expect(existsSync(resolve(__dirname, '../../../../src/components/canvas/imageSourcePickerKey.js'))).toBe(false)
  })
})

describe.each(TOOLBAR_FILES.map((filePath) => [fileLabel(filePath), filePath]))(
  '%s Image button popup ARIA wiring',
  (_label, filePath) => {
    const source = readFileSync(filePath, 'utf8')

    it('preserves Image (9) title and exposes menu popup attributes while open', () => {
      expect(source).toContain("title: 'Image (9)'")
      expect(source).toContain("aria-haspopup={isImageTool ? 'menu' : undefined}")
      expect(source).toContain('aria-expanded={isImageTool ? isImagePickerOpen : undefined}')
      expect(source).toContain("aria-controls={isImagePickerOpen ? 'image-source-picker-menu' : undefined}")
    })
  }
)
