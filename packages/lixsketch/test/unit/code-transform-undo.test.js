import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Minimal SVG group: attributes, children by selector, and the
// `transform.baseVal.consolidate()` the shape wrappers read x/y from.
function element(attributes = {}, children = {}) {
  const attrs = new Map(Object.entries(attributes))
  const childNodes = []
  const node = {
    tagName: attributes.tagName || '',
    children: childNodes,
    childNodes,
    style: {},
    textContent: '',
    parentNode: null,
    getAttribute: (name) => attrs.get(name) ?? null,
    hasAttribute: (name) => attrs.has(name),
    setAttribute: (name, value) => attrs.set(name, String(value)),
    removeAttribute: (name) => attrs.delete(name),
    querySelector: (selector) => children[selector] || childNodes.find((child) =>
      selector === child.tagName || (selector.startsWith('.') && child.getAttribute('class')?.split(/\s+/).includes(selector.slice(1)))
    ) || null,
    querySelectorAll: () => [],
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    appendChild(child) {
      if (!child) throw new TypeError('Cannot append an empty child')
      child.parentNode?.removeChild(child)
      child.parentNode = node
      childNodes.push(child)
      return child
    },
    removeChild(child) {
      const index = childNodes.indexOf(child)
      if (index < 0) throw new Error('Child is not attached')
      childNodes.splice(index, 1)
      child.parentNode = null
      return child
    },
    remove() { this.parentNode?.removeChild(this) },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    getBBox: () => ({ x: 0, y: 0, width: 100, height: 20 }),
    classList: { add: vi.fn(), remove: vi.fn(), contains: vi.fn(() => false) },
    transform: {
      baseVal: {
        numberOfItems: 1,
        consolidate() {
          const match = /translate\(([^,]+), ([^)]+)\)/.exec(attrs.get('transform') || '')
          return match ? { matrix: { a: 1, b: 0, e: Number(match[1]), f: Number(match[2]), multiply() { return this } } } : null
        },
      },
    },
  }
  return node
}

const body = element()
globalThis.document = {
  addEventListener: vi.fn(),
  getElementById: (id) => id === 'code-editor-styles' ? {} : null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: (tagName) => element({ tagName }),
  createElementNS: (_namespace, tagName) => element({ tagName }),
  createRange: () => ({ selectNodeContents: vi.fn() }),
  execCommand: vi.fn(),
  body,
}
globalThis.window = { getSelection: () => ({ removeAllRanges: vi.fn(), addRange: vi.fn() }) }
globalThis.svg = element()
svg.createSVGPoint = () => ({ x: 0, y: 0, matrixTransform() { return this } })
svg.createSVGMatrix = () => ({ multiply() { return this } })
svg.getScreenCTM = () => ({ inverse() { return this } })
globalThis.shapes = []
globalThis.currentShape = null

const { CodeShape } = await import('../../src/shapes/CodeShape.js')
globalThis.CodeShape = CodeShape
const { TextShape } = await import('../../src/shapes/TextShape.js')
const history = await import('../../src/core/UndoRedo.js')
const { nudgeSelection } = await import('../../src/core/CanvasCommands.js')
const { addCodeBlock } = await import('../../src/tools/codeTool.js')
const { beginUndoBatch, clearUndoHistory, endUndoBatch, pushTransformAction, redo, undo } = history
history.setTextReferences(null, null, svg)

function block(Shape = CodeShape) {
  const text = element({ 'font-size': '25px' })
  const background = element({ x: '-10', y: '-10', width: '120', height: '40' })
  const group = element(
    { transform: 'translate(10, 20)', 'data-x': '10', 'data-y': '20' },
    { text, '.code-background': background },
  )
  const shape = new Shape(group)
  shapes.push(shape)
  return { shape, group, text, background }
}

const nudge = (shape, dx, dy) =>
  nudgeSelection(dx, dy, { currentShape: shape, beginUndoBatch, endUndoBatch, pushTransformAction })

beforeEach(() => {
  clearUndoHistory()
  shapes.length = 0
  svg.children.length = 0
  body.children.length = 0
})

describe('undoing a code or text block transform (#396)', () => {
  it.each([['code', CodeShape], ['text', TextShape]])('undoes and redoes a nudged %s block', (_name, Shape) => {
    const { shape } = block(Shape)
    const arrow = { shapeName: 'arrow', attachedToStart: { shape }, attachedToEnd: null, updateAttachments: vi.fn() }
    shapes.push(arrow)
    nudge(shape, 5, -3)
    expect([shape.x, shape.y]).toEqual([15, 17])
    arrow.updateAttachments.mockClear()

    undo()
    expect([shape.x, shape.y]).toEqual([10, 20])
    expect(arrow.updateAttachments).toHaveBeenCalled()

    redo()
    expect([shape.x, shape.y]).toEqual([15, 17])
  })

  it('undoes the nudge, not the action before it', () => {
    const first = block().shape
    const second = block().shape
    nudge(first, 5, 0)
    nudge(second, 5, 0)
    undo()
    expect([first.x, second.x]).toEqual([15, 10])
  })

  it('restores the exact rotation, font size and background after a resize', () => {
    const { group, text, background } = block()
    group.setAttribute('transform', 'translate(10, 20) rotate(30, 50, 10)')
    const before = history.captureGroupPlacement(group)
    group.setAttribute('transform', 'translate(4, 6) rotate(30, 90, 18)')
    group.setAttribute('data-x', 4)
    text.setAttribute('font-size', '50px')
    background.setAttribute('width', 220)
    const after = history.captureGroupPlacement(group)
    // The stand-in the code tool passes for the block.
    pushTransformAction({ type: 'code', element: group, shapeName: 'code' }, { placement: before }, { placement: after })

    undo()
    expect(history.captureGroupPlacement(group)).toEqual(before)
    redo()
    expect(history.captureGroupPlacement(group)).toEqual(after)
  })

  it('returns a block dragged between frames to its old frame', () => {
    const { shape, group } = block()
    const [from, to] = ['from', 'to'].map((name) => ({ name, containedShapes: [], clipGroup: {} }))
    to.containedShapes.push(shape)
    shape.parentFrame = to
    pushTransformAction(
      { type: 'code', element: group, shapeName: 'code' },
      { x: 10, y: 20, parentFrame: from },
      { x: 60, y: 20, parentFrame: to },
    )
    undo()
    expect(to.containedShapes).toEqual([])
    expect(from.containedShapes).toEqual([shape])
    expect(shape.parentFrame).toBe(from)
    redo()
    expect(shape.parentFrame).toBe(to)
  })

  it('records a placement for every drag, resize and rotate in the code tool', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../../src/tools/codeTool.js'), 'utf8')
    expect(source.match(/pushTransformAction\(/g)).toHaveLength(3)
    expect(source.match(/placement: initialCodePlacement/g)).toHaveLength(3)
    expect(source.match(/placement: captureGroupPlacement\(selectedCodeBlock\)/g)).toHaveLength(3)
  })

  it('undoes and redoes code block creation through codeTool without duplicates', () => {
    vi.useFakeTimers()
    try {
      addCodeBlock({ clientX: 10, clientY: 20 })

      const [createdShape] = shapes
      const createdGroup = createdShape.group
      expect(createdShape).toBeInstanceOf(CodeShape)
      expect(createdGroup.parentNode).toBe(svg)
      expect(svg.children.filter((child) => child === createdGroup)).toHaveLength(1)

      undo()
      expect(shapes).not.toContain(createdShape)
      expect(createdGroup.parentNode).toBeNull()
      expect(svg.children).not.toContain(createdGroup)

      redo()
      expect(shapes).toEqual([createdShape])
      expect(createdShape.group).toBe(createdGroup)
      expect(createdGroup.parentNode).toBe(svg)
      expect(svg.children.filter((child) => child === createdGroup)).toHaveLength(1)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })
})
