import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Small DOM double with real sibling ordering, including move semantics.
function makeNode(name) {
  return {
    name,
    children: [],
    parentNode: null,
    get firstChild() { return this.children[0] || null },
    get nextSibling() {
      const siblings = this.parentNode?.children
      return siblings?.[siblings.indexOf(this) + 1] || null
    },
    querySelector: () => null,
    appendChild(child) { return this.insertBefore(child, null) },
    removeChild(child) {
      this.children.splice(this.children.indexOf(child), 1)
      child.parentNode = null
    },
    insertBefore(child, reference) {
      if (reference === child) return child
      if (reference && reference.parentNode !== this) throw new Error('Reference is not a child')
      child.parentNode?.removeChild(child)
      const index = reference ? this.children.indexOf(reference) : this.children.length
      this.children.splice(index, 0, child)
      child.parentNode = this
      return child
    },
  }
}

const svgNode = makeNode('svg')
globalThis.document = { addEventListener: vi.fn(), getElementById: () => null }
globalThis.window = {}
globalThis.svg = svgNode
globalThis.shapes = []
globalThis.currentShape = null

const {
  beginUndoBatch,
  clearUndoHistory,
  endUndoBatch,
  pushDeleteAction,
  redo,
  setTextReferences,
  undo,
} = await import('../../src/core/UndoRedo.js')
setTextReferences(null, null, svgNode)

function add(name, extra = {}) {
  const shape = { name, shapeName: 'rectangle', group: makeNode(name), parentFrame: null, ...extra }
  svgNode.appendChild(shape.group)
  shapes.push(shape)
  return shape
}

function addImage(name) {
  const shape = add(name, { shapeName: 'image', type: 'image' })
  // Same as ImageShape.restore() / remove().
  shape.restore = () => {
    if (!shape.group.parentNode) svgNode.appendChild(shape.group)
    if (!shapes.includes(shape)) shapes.push(shape)
  }
  shape.remove = () => {
    shape.group.parentNode?.removeChild(shape.group)
    if (shapes.includes(shape)) shapes.splice(shapes.indexOf(shape), 1)
  }
  return shape
}

function addFrame(name, children) {
  const clipGroup = makeNode(`${name}-contents`)
  const frame = add(name, {
    shapeName: 'frame',
    clipGroup,
    containedShapes: [],
    addShapeToFrame(child) {
      if (!this.containedShapes.includes(child)) this.containedShapes.push(child)
      child.parentFrame = this
      clipGroup.appendChild(child.group)
    },
  })
  svgNode.appendChild(clipGroup)
  for (const child of children) frame.addShapeToFrame(add(child))
  return frame
}

function remove(shape, meta = {}) {
  const shapeIndex = shapes.indexOf(shape)
  shapes.splice(shapeIndex, 1)
  svgNode.removeChild(shape.group)
  pushDeleteAction(shape, { shapeIndex, ...meta })
}

const drawn = () => svgNode.children.map((child) => child.name)
const listed = () => shapes.map((shape) => shape.name)

beforeEach(() => {
  clearUndoHistory()
  shapes.length = 0
  for (const child of [...svgNode.children]) svgNode.removeChild(child)
})

describe('stacking order after undoing a delete (#395)', () => {
  it.each([[0, 'back'], [1, 'middle'], [2, 'front']])('returns the shape at index %i (%s) to its layer', (index) => {
    const all = ['a', 'b', 'c'].map((name) => add(name))
    remove(all[index])
    undo()
    expect(drawn()).toEqual(['a', 'b', 'c'])
    expect(listed()).toEqual(['a', 'b', 'c'])
    redo()
    undo()
    expect(drawn()).toEqual(['a', 'b', 'c'])
  })

  it('returns an image to its layer', () => {
    const image = addImage('image')
    add('b')
    remove(image)
    undo()
    expect(drawn()).toEqual(['image', 'b'])
    expect(listed()).toEqual(['image', 'b'])
  })

  it('returns a batch of shapes to their layers', () => {
    const [a, , c] = ['a', 'b', 'c', 'd'].map((name) => add(name))
    const batch = beginUndoBatch()
    remove(a)
    remove(c)
    endUndoBatch(batch, 'multi-delete')
    undo()
    expect(drawn()).toEqual(['a', 'b', 'c', 'd'])
  })

  it('returns a frame and its contents below the shapes above it', () => {
    const frame = addFrame('frame', ['child'])
    add('b')
    const childSnapshot = [...frame.containedShapes]
    for (const child of childSnapshot) {
      svgNode.appendChild(child.group)
      child.parentFrame = null
    }
    frame.containedShapes = []
    svgNode.removeChild(frame.clipGroup)
    remove(frame, { childSnapshot })
    expect(drawn()).toEqual(['b', 'child'])

    undo()
    expect(drawn()).toEqual(['frame', 'frame-contents', 'b'])
    expect(frame.clipGroup.children.map((child) => child.name)).toEqual(['child'])
  })

  it('puts the shape on top when its position is unknown', () => {
    const a = add('a')
    add('b')
    remove(a, { shapeIndex: -1 })
    undo()
    expect(drawn()).toEqual(['b', 'a'])
    expect(listed()).toEqual(['b', 'a'])
  })
})

describe('delete paths record the position', () => {
  const root = resolve(import.meta.dirname, '../../../..')
  const engine = 'packages/lixsketch/src'
  it.each([
    `${engine}/core/CanvasCommands.js`,
    `${engine}/core/Selection.js`,
    ...['arrow', 'circle', 'frame', 'freehand', 'icon', 'image', 'line', 'rectangle']
      .map((tool) => `${engine}/tools/${tool}Tool.js`),
  ])('%s', (file) => {
    const calls = readFileSync(resolve(root, file), 'utf8').match(/pushDeleteAction\([^)]*\)/g)
    expect(calls?.length).toBeGreaterThan(0)
    for (const call of calls) expect(call).toContain('shapeIndex: idx')
  })

  it.each([
    'src/hooks/useKeyboardShortcuts.js',
    'src/components/canvas/ContextMenu.jsx',
    `${engine}/react/components/canvas/ContextMenu.jsx`,
    `${engine}/EngineShortcuts.js`,
  ])('%s delegates single-shape deletion to deleteSingleShape', (file) => {
    const source = readFileSync(resolve(root, file), 'utf8')
    expect(source).toMatch(/import\s*\{[^}]*\bdeleteSingleShape\b[^}]*\}\s*from/)
    expect(source).toMatch(/deleteSingleShape\([^)]*window\)/)
  })
})
