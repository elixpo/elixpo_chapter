import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const SAVE_MODAL_FILE = resolve(__dirname, '../../../../src/components/modals/SaveModal.jsx')

describe('src/components/modals/SaveModal.jsx accessibility wiring', () => {
  const source = readFileSync(SAVE_MODAL_FILE, 'utf8')

  it('declares dialog semantics labelled by the heading', () => {
    expect(source).toContain('role="dialog"')
    expect(source).toContain('aria-modal="true"')
    expect(source).toContain('aria-labelledby="save-modal-title"')
    expect(source).toContain('id="save-modal-title"')
  })

  it('reuses dialogFocus helpers for focus trap and focus restoration without adding a competing Escape listener', () => {
    expect(source).toContain("from '@/utils/dialogFocus'")
    expect(source).toContain('getTabFocusTarget(dialogRef.current')
    expect(source).toContain('restoreFocus(')
    expect(source).not.toContain("event.key === 'Escape'")
    expect(source).not.toContain("e.key === 'Escape'")
  })

  it('gives every button an explicit type="button"', () => {
    const buttons = []
    let pos = 0
    while (true) {
      const start = source.indexOf('<button', pos)
      if (start === -1) break
      let depth = 0
      let quote = null
      let end = start
      for (let i = start; i < source.length; i += 1) {
        const ch = source[i]
        if (quote) {
          if (ch === quote && source[i - 1] !== '\\') quote = null
        } else if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch
        } else if (ch === '{') {
          depth += 1
        } else if (ch === '}') {
          depth = Math.max(0, depth - 1)
        } else if (ch === '>' && depth === 0) {
          end = i + 1
          break
        }
      }
      buttons.push(source.slice(start, end))
      pos = end
    }
    expect(buttons.length).toBeGreaterThan(0)
    const missing = buttons.filter((tag) => !/\btype="button"/.test(tag))
    expect(missing).toEqual([])
  })

  it('wires WAI-ARIA tablist, tabs, and one tabpanel per section', () => {
    expect(source).toContain('role="tablist"')
    expect(source).toContain('role="tab"')
    expect(source).toContain('aria-selected={active}')
    expect(source).toContain('aria-controls={`save-tabpanel-${tab.id}`}')
    for (const id of ['save', 'export', 'share', 'publish']) {
      expect(source).toContain(`id="save-tabpanel-${id}"`)
      expect(source).toContain(`aria-labelledby="save-tab-${id}"`)
    }
    expect(source.match(/role="tabpanel"/g)).toHaveLength(4)
  })

  it('exposes group semantics and aria-pressed on Background and Scale toggles', () => {
    expect(source).toContain('role="group" aria-label="Export background"')
    expect(source).toContain('aria-pressed={bgMode === opt.value}')
    expect(source).toContain('role="group" aria-labelledby="save-export-scale-label"')
    expect(source).toContain('aria-pressed={exportScale === s}')
  })

  it('associates explicit labels with every input and textarea', () => {
    const ids = [
      'save-workspace-name',
      'save-collab-link',
      'save-view-only-link',
      'save-published-url',
      'save-publish-title',
      'save-publish-description',
      'save-publish-tags',
    ]
    for (const id of ids) {
      expect(source).toContain(`htmlFor="${id}"`)
      expect(source).toContain(`id="${id}"`)
    }
  })
})
