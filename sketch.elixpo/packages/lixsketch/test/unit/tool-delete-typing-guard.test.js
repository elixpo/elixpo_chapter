import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isTypingTarget } from '../../src/EngineShortcuts.js'

const TOOL_FILES = [
  'arrowTool.js',
  'circleTool.js',
  'frameTool.js',
  'freehandTool.js',
  'iconTool.js',
  'imageTool.js',
  'lineTool.js',
]

describe('isTypingTarget', () => {
  it('returns true for text inputs, textarea, select, and contentEditable elements', () => {
    expect(isTypingTarget({ tagName: 'INPUT', type: 'text' })).toBe(true)
    expect(isTypingTarget({ tagName: 'input', type: 'search' })).toBe(true)
    expect(isTypingTarget({ tagName: 'INPUT' })).toBe(true)
    expect(isTypingTarget({ tagName: 'TEXTAREA' })).toBe(true)
    expect(isTypingTarget({ tagName: 'SELECT' })).toBe(true)
    expect(isTypingTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true)
  })

  it('returns false for non-text inputs, canvas/body elements, and null', () => {
    expect(isTypingTarget({ tagName: 'INPUT', type: 'range' })).toBe(false)
    expect(isTypingTarget({ tagName: 'INPUT', type: 'checkbox' })).toBe(false)
    expect(isTypingTarget({ tagName: 'INPUT', type: 'color' })).toBe(false)
    expect(isTypingTarget({ tagName: 'INPUT', type: 'button' })).toBe(false)
    expect(isTypingTarget({ tagName: 'SVG' })).toBe(false)
    expect(isTypingTarget({ tagName: 'BODY' })).toBe(false)
    expect(isTypingTarget(null)).toBe(false)
  })
})

describe('tool Delete keydown listeners guard typing targets', () => {
  for (const file of TOOL_FILES) {
    it(`${file} imports isTypingTarget and guards Delete keydown`, () => {
      const source = readFileSync(
        resolve(import.meta.dirname, '../../src/tools', file),
        'utf8',
      )

      expect(source).toMatch(/import\s+\{\s*isTypingTarget\s*\}\s+from\s+'\.\.\/EngineShortcuts\.js'/)

      const deleteHandlerMatch = source.match(
        /document\.addEventListener\('keydown',\s*\(e\)\s*=>\s*\{([\s\S]*?)\}\);/,
      )
      expect(deleteHandlerMatch, `Expected keydown handler in ${file}`).not.toBeNull()

      const body = deleteHandlerMatch[1]
      const guardIndex = body.indexOf('if (isTypingTarget(e.target)) return;')
      const deleteIndex = body.indexOf("e.key === 'Delete'")

      expect(guardIndex).toBeGreaterThanOrEqual(0)
      expect(deleteIndex).toBeGreaterThan(guardIndex)
    })
  }
})
