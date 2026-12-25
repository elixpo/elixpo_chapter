import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ACTIONABLE_SECTIONS = new Set(['App', 'Export', 'Editor', 'Selection', 'Tools', 'Links'])

function extractCanvasCommands(source) {
  const match = source.match(/const CANVAS_COMMANDS = \[([\s\S]*?)\n\]/)
  expect(match).toBeTruthy()
  const entries = []
  for (const line of match[1].split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    const label = trimmed.match(/label:\s*'([^']+)'/)?.[1]
    const section = trimmed.match(/section:\s*'([^']+)'/)?.[1]
    const action = trimmed.match(/action:\s*'([^']+)'/)?.[1] || null
    if (label && section) entries.push({ label, section, action })
  }
  return entries
}

describe('CommandPalette CANVAS_COMMANDS coverage', () => {
  const files = [
    resolve(__dirname, '../../../../src/components/modals/CommandPalette.jsx'),
    resolve(__dirname, '../../src/react/components/modals/CommandPalette.jsx'),
  ]

  it.each(files)('every entry in actionable sections has a wired action (%s)', (filePath) => {
    const source = readFileSync(filePath, 'utf8')
    const entries = extractCanvasCommands(source)
    const missing = entries.filter((e) => ACTIONABLE_SECTIONS.has(e.section) && !e.action)
    expect(missing).toEqual([])

    for (const action of ['zoomIn', 'zoomOut', 'zoomReset', 'zoomFit', 'tool:icon']) {
      expect(entries.some((e) => e.action === action)).toBe(true)
    }
    expect(source).toContain("'tool:icon': TOOLS.ICON")
    expect(source).toContain("case 'zoomIn':")
    expect(source).toContain("case 'zoomOut':")
    expect(source).toContain("case 'zoomReset':")
    expect(source).toContain("case 'zoomFit':")
  })

  it('wires Share and Live collaboration to SaveModal share tab in the web app', () => {
    const appSource = readFileSync(files[0], 'utf8')
    const entries = extractCanvasCommands(appSource)
    expect(entries.find((e) => e.label === 'Share')?.action).toBe('share')
    expect(entries.find((e) => e.label === 'Live collaboration...')?.action).toBe('liveCollab')
    expect(appSource).toContain("openSaveModal('share')")
  })
})
