import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const node = () => ({
  children: [],
  parentNode: null,
  get firstChild() { return this.children[0] || null },
  get nextSibling() {
    const siblings = this.parentNode?.children
    return siblings?.[siblings.indexOf(this) + 1] || null
  },
  style: {},
  addEventListener() {},
  removeEventListener() {},
  setAttribute() {},
  getAttribute: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  appendChild(child) {
    return this.insertBefore(child, null)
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
  removeChild(child) {
    this.children.splice(this.children.indexOf(child), 1)
    child.parentNode = null
  },
})

globalThis.document = {
  addEventListener: () => {},
  getElementById: () => null,
  querySelectorAll: () => [],
  querySelector: () => null,
  createElementNS: node,
  body: { classList: { contains: () => true }, style: {} },
}
globalThis.window = globalThis
globalThis.addEventListener = () => {}
globalThis.svg = node()
globalThis.rough = { svg: () => ({}) }
globalThis.shapes = []
globalThis.currentShape = null
globalThis.currentZoom = 1
globalThis.Arrow = class {}

const { clearUndoHistory, setTextReferences, undo } = await import('../../src/core/UndoRedo.js')
await import('../../src/core/Selection.js')
const { cutSelected, initCopyPaste, collectSelectionData } = await import('../../src/core/CopyPaste.js')
initCopyPaste()
setTextReferences(null, null, svg)
window.multiSelection.updateControls = () => {}

function add(shapeID, extra = {}) {
  const shape = {
    shapeID,
    shapeName: 'rectangle',
    x: 0,
    y: 0,
    width: 50,
    height: 50,
    rotation: 0,
    options: {},
    group: node(),
    parentFrame: null,
    isSelected: false,
    addAnchors: vi.fn(),
    removeSelection: vi.fn(),
    ...extra,
  }
  svg.appendChild(shape.group)
  shapes.push(shape)
  return shape
}

function addFrame(shapeID, children) {
  const frame = add(shapeID, {
    shapeName: 'frame',
    clipGroup: node(),
    containedShapes: [],
    addShapeToFrame(child) {
      if (!this.containedShapes.includes(child)) this.containedShapes.push(child)
      child.parentFrame = this
      this.clipGroup.appendChild(child.group)
    },
  })
  svg.appendChild(frame.clipGroup)
  for (const child of children) frame.addShapeToFrame(child)
  return frame
}

const ids = () => shapes.map((shape) => shape.shapeID).sort()

beforeEach(() => {
  window.multiSelection.clearSelection()
  clearUndoHistory()
  shapes.length = 0
  delete window.__requestLinkedShapeDeletion
  delete window.__requestCanvasResetConfirmation
})

describe('cut (#399)', () => {
  it('cuts the right-clicked shape, not the one selected before', () => {
    const [a, b] = [add('a'), add('b', { x: 200 })]
    window.selectShape(a)
    window.selectShape(b)
    expect(a.isSelected).toBe(false)
    expect(collectSelectionData().shapes.map((data) => data.x)).toEqual([200])

    expect(cutSelected()).toBe(true)
    expect(ids()).toEqual(['a'])
    expect(b.group.parentNode).toBeNull()
    undo()
    expect(ids()).toEqual(['a', 'b'])
  })

  it('deletes nothing without a selection', () => {
    add('a')
    expect(cutSelected()).toBe(false)
    expect(ids()).toEqual(['a'])
  })

  it('deletes nothing when part of the selection cannot be copied', () => {
    window.multiSelection.addShape(add('a'))
    window.multiSelection.addShape(add('b', { shapeName: 'unknown' }))
    expect(cutSelected()).toBe(false)
    expect(ids()).toEqual(['a', 'b'])
  })

  it('cuts everything on the canvas without the reset prompt', () => {
    window.__requestCanvasResetConfirmation = vi.fn()
    window.selectShape(add('a'))
    expect(cutSelected()).toBe(true)
    expect(window.__requestCanvasResetConfirmation).not.toHaveBeenCalled()
    expect(ids()).toEqual([])
  })

  it('cuts a frame with its contents and restores both on undo', () => {
    const child = add('child')
    const frame = addFrame('frame', [child])
    add('other')
    window.multiSelection.addShape(frame)
    expect(cutSelected()).toBe(true)
    expect(ids()).toEqual(['other'])
    undo()
    expect(ids()).toEqual(['child', 'frame', 'other'])
    expect(frame.containedShapes).toEqual([child])
    expect(child.group.parentNode).toBe(frame.clipGroup)
  })

  it('waits for confirmation when a shape is linked to a document', () => {
    let confirm
    window.__requestLinkedShapeDeletion = (_targets, onConfirm) => { confirm = onConfirm; return true }
    window.selectShape(add('a'))
    expect(cutSelected()).toBe(true)
    expect(ids()).toEqual(['a'])
    confirm()
    expect(ids()).toEqual([])
  })
})

describe('selecting the right-clicked shape', () => {
  it('keeps a selection that already contains it', () => {
    const [a, b] = [add('a'), add('b')]
    window.multiSelection.addShape(a)
    window.multiSelection.addShape(b)
    window.selectShape(a)
    expect([...window.multiSelection.selectedShapes]).toEqual([a, b])
  })

  it('selects its whole group', () => {
    const [a, b] = [add('a', { groupId: 'g' }), add('b', { groupId: 'g' })]
    add('c')
    window.selectShape(b)
    expect([...window.multiSelection.selectedShapes]).toEqual([a, b])
  })
})

describe('cut entry points', () => {
  const root = resolve(import.meta.dirname, '../../../..')
  const read = (file) => readFileSync(resolve(root, file), 'utf8')
  it.each(['src/hooks/useKeyboardShortcuts.js', 'packages/lixsketch/src/EngineShortcuts.js'])('%s handles Ctrl+X', (file) => {
    expect(read(file)).toMatch(/key === 'x'[^}]*cutSelected/)
  })
  it.each([
    'src/components/canvas/ContextMenu.jsx',
    'packages/lixsketch/src/react/components/canvas/ContextMenu.jsx',
  ])('%s selects the shape and uses the shared cut', (file) => {
    expect(read(file)).toContain('window.selectShape?.(shape)')
    expect(read(file)).toMatch(/handleCut = \(\) => \{\s*window\.cutSelected/)
  })
})
