import { beforeEach, describe, expect, it } from 'vitest'

// Minimal DOM + RoughJS stand-ins so the real Arrow class can render.
function node(name) {
  const attrs = new Map()
  return {
    name,
    children: [],
    parentNode: null,
    attrs,
    setAttribute(k, v) { attrs.set(k, String(v)) },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null },
    removeAttribute(k) { attrs.delete(k) },
    addEventListener() {},
    removeEventListener() {},
    appendChild(child) {
      child.parentNode?.removeChild(child)
      this.children.push(child)
      child.parentNode = this
      return child
    },
    removeChild(child) {
      this.children = this.children.filter(c => c !== child)
      child.parentNode = null
      return child
    },
  }
}

const generator = {
  path: () => node('rough-path'),
  linearPath: () => node('rough-linear'),
  polygon: () => node('rough-polygon'),
  circle: () => node('rough-circle'),
}

globalThis.document = {
  createElementNS: (_ns, name) => node(name),
  querySelectorAll: () => [],
  getElementById: () => null,
  addEventListener() {},
}
globalThis.window = { getComputedStyle: () => ({ backgroundColor: '#fff' }) }
globalThis.svg = node('svg')
globalThis.rough = { svg: () => generator }
globalThis.currentZoom = 1
globalThis.shapes = []
globalThis.currentShape = null

const { Arrow } = await import('../../src/shapes/Arrow.js')
globalThis.Arrow = Arrow
const { clearUndoHistory, redo, undo } = await import('../../src/core/UndoRedo.js')
const { detachArrows } = await import('../../src/tools/arrowTool.js')

function box(id, x = 200) {
  return {
    shapeID: id,
    shapeName: 'rectangle',
    x,
    y: 0,
    width: 100,
    height: 100,
    rotation: 0,
    options: {},
    group: node(`${id}-group`),
  }
}

function boundArrow(target, y = 50) {
  const arrow = new Arrow({ x: 50, y }, { x: 150, y })
  arrow.attachedToStart = { shape: target, side: 'left', offset: { x: 0, y: 0 } }
  shapes.push(arrow)
  return arrow
}

describe('detach arrows', () => {
  beforeEach(() => {
    clearUndoHistory()
    shapes.length = 0
    currentShape = null
  })

  it('detaches a bound arrow and restores the binding on undo', () => {
    const target = box('rect-1')
    shapes.push(target)
    const arrow = boundArrow(target)
    const start = { ...arrow.startPoint }

    expect(detachArrows([arrow])).toBe(1)
    expect(arrow.attachedToStart).toBeNull()
    expect(arrow.startPoint).toEqual(start)

    undo()
    expect(arrow.attachedToStart?.shape).toBe(target)

    redo()
    expect(arrow.attachedToStart).toBeNull()
  })

  it('returns 0 and records nothing for an unbound arrow', () => {
    const arrow = new Arrow({ x: 0, y: 0 }, { x: 50, y: 50 })
    shapes.push(arrow)

    expect(detachArrows([arrow])).toBe(0)

    undo()
    expect(shapes).toHaveLength(1)
  })

  it('detaches a multi-selection in one undo step', () => {
    const target = box('rect-1')
    shapes.push(target)
    const first = boundArrow(target, 50)
    const second = boundArrow(target, 100)

    expect(detachArrows([first, second])).toBe(2)
    expect(first.attachedToStart).toBeNull()
    expect(second.attachedToStart).toBeNull()

    undo()
    expect(first.attachedToStart?.shape).toBe(target)
    expect(second.attachedToStart?.shape).toBe(target)
  })
})
