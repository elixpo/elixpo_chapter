import { beforeEach, describe, expect, it } from 'vitest'

// Minimal DOM + RoughJS stand-ins so the real Arrow class can render.
function node(name) {
  const attrs = new Map()
  return {
    name,
    children: [],
    parentNode: null,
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
      this.children = this.children.filter((c) => c !== child)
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
const { beginUndoBatch, clearUndoHistory, endUndoBatch, pushDeleteAction, rebindUndoHistory, redo, setTextReferences, undo } =
  await import('../../src/core/UndoRedo.js')
const { cleanupAttachments } = await import('../../src/tools/arrowTool.js')
setTextReferences(null, null, svg)

function box(id, x, shapeName = 'rectangle') {
  const shape = { shapeID: id, shapeName, x, y: 0, width: 100, height: 100, rotation: 0, options: {}, group: node(id) }
  if (shapeName === 'image') {
    shape.type = 'image'
    shape.restore = () => { shapes.push(shape) }
    shape.remove = () => { shapes.splice(shapes.indexOf(shape), 1) }
  }
  svg.appendChild(shape.group)
  shapes.push(shape)
  return shape
}

function connect(from, to) {
  const arrow = new Arrow({ x: 100, y: 50 }, { x: 300, y: 50 })
  arrow.attachedToStart = { shape: from, side: 'right', offset: { x: 0, y: 50 } }
  arrow.attachedToEnd = { shape: to, side: 'left', offset: { x: 0, y: 50 } }
  shapes.push(arrow)
  arrow.updateAttachments()
  return arrow
}

// The order every delete path uses: cleanup, remove, then record.
function remove(shape) {
  cleanupAttachments(shape)
  shapes.splice(shapes.indexOf(shape), 1)
  shape.group.parentNode?.removeChild(shape.group)
  pushDeleteAction(shape)
}

let a, b, arrow
beforeEach(() => {
  clearUndoHistory()
  shapes.length = 0
  a = box('a', 0)
  b = box('b', 300)
  arrow = connect(a, b)
})

describe('undoing a delete re-attaches arrows (#394)', () => {
  it.each(['start', 'end'])('binds the %s of the arrow again and follows the shape', (end) => {
    const [shape, key, point] = end === 'start' ? [a, 'attachedToStart', 'startPoint'] : [b, 'attachedToEnd', 'endPoint']
    const binding = { ...arrow[key] }
    const before = { ...arrow[point] }
    remove(shape)
    expect(arrow[key]).toBeNull()

    undo()
    expect(arrow[key]).toEqual(binding)
    expect(arrow[point]).toEqual(before)

    shape.y += 40
    arrow.updateAttachments()
    expect(arrow[point].y).toBe(before.y + 40)
  })

  it('detaches again on redo and re-attaches on the next undo', () => {
    remove(a)
    undo()
    redo()
    expect(arrow.attachedToStart).toBeNull()
    expect(arrow.attachedToEnd.shape).toBe(b)
    undo()
    expect(arrow.attachedToStart.shape).toBe(a)
  })

  it('works for images', () => {
    const image = box('image', 0, 'image')
    const second = connect(image, b)
    remove(image)
    undo()
    expect(second.attachedToStart.shape).toBe(image)
    redo()
    expect(second.attachedToStart).toBeNull()
  })

  it.each([
    ['shape, arrow, shape', () => [a, arrow, b]],
    ['arrow last', () => [a, b, arrow]],
    ['arrow first', () => [arrow, a, b]],
  ])('restores both ends after a batch delete (%s)', (_name, order) => {
    const batch = beginUndoBatch()
    order().forEach(remove)
    endUndoBatch(batch, 'multi-delete')
    expect(shapes).toHaveLength(0)
    undo()
    expect(arrow.attachedToStart.shape).toBe(a)
    expect(arrow.attachedToEnd.shape).toBe(b)
  })

  it('uses the current shapes after a collaboration reload', () => {
    remove(a)
    const reloaded = connect(b, b)
    reloaded.shapeID = arrow.shapeID
    reloaded.attachedToStart = null
    shapes.splice(shapes.indexOf(arrow), 1)
    rebindUndoHistory(shapes)
    undo()
    expect(reloaded.attachedToStart.shape).toBe(a)
  })

  it('ignores a cleanup that did not belong to the delete', async () => {
    cleanupAttachments(a)
    await Promise.resolve()
    shapes.splice(shapes.indexOf(a), 1)
    pushDeleteAction(a)
    undo()
    expect(arrow.attachedToStart).toBeNull()
  })
})
