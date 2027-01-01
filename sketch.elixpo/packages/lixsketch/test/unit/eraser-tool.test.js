import { beforeEach, describe, expect, it, vi } from 'vitest'

const targeted = new Set()
const multiSelection = {
  selectedShapes: new Set(),
  clearSelection() { this.selectedShapes.clear() },
}

vi.mock('../../src/core/Selection.js', () => ({ multiSelection }))
vi.mock('../../src/core/EraserTrail.js', () => ({
  createEraserTrail: vi.fn(),
  updateEraserTrail: vi.fn(),
  fadeOutEraserTrail: vi.fn(),
  forceCleanupEraserTrail: vi.fn(),
  getIsErasing: () => true,
  setIsErasing: vi.fn(),
  getTargetedElements: () => targeted,
}))

function node() {
  const attributes = new Map()
  return {
    children: [],
    parentNode: null,
    style: {},
    dataset: {},
    setAttribute(key, value) { attributes.set(key, String(value)) },
    getAttribute(key) { return attributes.get(key) ?? null },
    appendChild(child) {
      this.children.push(child)
      child.parentNode = this
      return child
    },
    removeChild(child) {
      this.children = this.children.filter(candidate => candidate !== child)
      child.parentNode = null
    },
  }
}

const listeners = {}
const svgNode = node()
svgNode.addEventListener = (type, listener) => { listeners[type] = listener }

globalThis.svg = svgNode
globalThis.isEraserToolActive = true
globalThis.ACTION_DELETE = 'delete'
globalThis.document = { elementFromPoint: vi.fn(), body: {} }
globalThis.window = { shapes: [], historyStack: [] }

await import('../../src/tools/eraserTool.js')

function add(name, parent = svgNode) {
  const shape = { name, group: node() }
  parent.appendChild(shape.group)
  window.shapes.push(shape)
  return shape
}

function erase(shape) {
  document.elementFromPoint.mockReturnValue(shape.group.appendChild(node()))
  listeners.pointerdown({ clientX: 0, clientY: 0 })
  listeners.pointerup()
}

describe('eraser', () => {
  let deleted

  beforeEach(() => {
    window.shapes = []
    deleted = []
    window.deleteSelectedShapes = vi.fn(() => {
      deleted.push(...[...multiSelection.selectedShapes].map(shape => shape.name))
    })
  })

  it('erases only the touched shape inside a frame', () => {
    const frameContents = svgNode.appendChild(node())
    const one = add('one', frameContents)
    add('two', frameContents)

    erase(one)

    expect(deleted).toEqual(['one'])
    expect(frameContents.parentNode).toBe(svgNode)
  })

  it('goes through the normal delete, so it can be undone', () => {
    const shape = add('box')

    erase(shape)

    expect(window.deleteSelectedShapes).toHaveBeenCalledWith({ confirmReset: false })
    expect(shape.group.style.opacity).toBe('1')
  })
})