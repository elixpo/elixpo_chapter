import { beforeEach, describe, expect, it, vi } from 'vitest'

globalThis.document = {
  addEventListener: vi.fn(),
  getElementById: () => null,
  querySelectorAll: () => [],
  createElementNS: () => ({ setAttribute: vi.fn(), appendChild: vi.fn(), querySelectorAll: () => [] }),
  body: { classList: { contains: () => true } },
}
globalThis.window = { shapes: [] }
globalThis.rough = { svg: () => ({}) }
globalThis.svg = {
  querySelector: () => null,
  appendChild: vi.fn(),
  insertBefore: vi.fn(),
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
}

const { findTextOnCanvas } = await import('../../src/core/SceneSerializer.js')

describe('findTextOnCanvas', () => {
  beforeEach(() => {
    globalThis.window.shapes = []
    globalThis.window.multiSelection = undefined
  })

  it('returns empty array for empty or whitespace queries', () => {
    globalThis.window.shapes = [{ shapeName: 'rectangle', label: 'API Gateway', x: 0, y: 0, width: 100, height: 50 }]
    expect(findTextOnCanvas('')).toEqual([])
    expect(findTextOnCanvas('   ')).toEqual([])
  })

  it('finds embedded labels on rectangles, circles, arrows, and lines with accurate bounds', () => {
    const rect = { shapeName: 'rectangle', label: 'Auth Service', x: 10, y: 20, width: 120, height: 60 }
    const circle = { shapeName: 'circle', label: 'Auth Cache', x: 200, y: 150, rx: 40, ry: 25 }
    const arrow = {
      shapeName: 'arrow',
      label: 'auth token',
      startPoint: { x: 130, y: 50 },
      endPoint: { x: 260, y: 90 },
    }
    const line = {
      shapeName: 'line',
      label: 'sync auth',
      startPoint: { x: 50, y: 300 },
      endPoint: { x: 20, y: 240 },
    }
    const frame = { shapeName: 'frame', frameName: 'Auth Flow', x: 0, y: 0, width: 400, height: 400 }
    const emptyRect = { shapeName: 'rectangle', label: '   ', x: 5, y: 5, width: 10, height: 10 }

    globalThis.window.shapes = [rect, circle, arrow, line, frame, emptyRect]
    const results = findTextOnCanvas('auth')

    expect(results).toHaveLength(5)
    expect(results.map((r) => r.type)).toEqual(['rectangle', 'circle', 'arrow', 'line', 'frame'])
    expect(results[1].bounds).toEqual({ x: 160, y: 125, width: 80, height: 50 })
    expect(results[2].bounds).toEqual({ x: 130, y: 50, width: 130, height: 40 })
    expect(results[3].bounds).toEqual({ x: 20, y: 240, width: 30, height: 60 })
  })

  it('continues to search text/code SVG nodes and falls back to shape.text when DOM is absent', () => {
    const domText = {
      shapeName: 'text',
      x: 40,
      y: 80,
      width: 90,
      height: 24,
      group: {
        querySelectorAll: (sel) => (sel === 'text, tspan' ? [{ textContent: 'Hello' }, { textContent: 'Gateway' }] : []),
      },
    }
    const headlessCode = { shapeName: 'code', text: 'gateway.listen(8080)', x: 10, y: 10, width: 200, height: 60 }

    globalThis.window.shapes = [domText, headlessCode]
    const results = findTextOnCanvas('gateway')
    expect(results.map((r) => r.shape)).toEqual([domText, headlessCode])
  })
})
