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
    appendChild(child) { return this.insertBefore(child, null) },
    removeChild(child) {
      this.children.splice(this.children.indexOf(child), 1)
      child.parentNode = null
    },
    insertBefore(child, reference) {
      if (reference === child) return child
      child.parentNode?.removeChild(child)
      const index = reference ? this.children.indexOf(reference) : this.children.length
      this.children.splice(index, 0, child)
      child.parentNode = this
      return child
    },
  }
}

globalThis.document = { addEventListener: vi.fn(), getElementById: () => null }
globalThis.window = globalThis
globalThis.shapes = []
globalThis.currentShape = null

const { clearUndoHistory, redo, undo } = await import('../../src/core/UndoRedo.js')
const { initLayerOrder } = await import('../../src/core/LayerOrder.js')
const { initCanvasCommands } = await import('../../src/core/CanvasCommands.js')
initLayerOrder()
initCanvasCommands()

const ACTIONS = ['bringForward', 'sendBackward', 'bringToFront', 'sendToBack']
let svg

function add(name, parent = svg, isFrame = false) {
  const shape = { shapeID: name, name, group: makeNode(name), isSelected: true }
  parent.appendChild(shape.group)
  if (isFrame) {
    shape.clipGroup = makeNode(`${name}-contents`)
    parent.appendChild(shape.clipGroup)
  }
  shapes.push(shape)
  return shape
}

const select = (...selected) => { window.multiSelection = { selectedShapes: new Set(selected), updateControls: vi.fn() } }
const tree = (node) => node.children.map((child) => (child.children.length ? [child.name, tree(child)] : child.name))
const state = () => ({ listed: shapes.map((shape) => shape.name), drawn: tree(svg) })

beforeEach(() => {
  clearUndoHistory()
  shapes.length = 0
  svg = makeNode('svg')
  window.currentShape = null
  select()
})

describe('undoing layer order changes (#398)', () => {
  it.each(ACTIONS)('undoes and redoes %s', (action) => {
    const all = ['a', 'b', 'c', 'd'].map((name) => add(name))
    const before = state()
    window.__layerOrder[action](all[1])
    const after = state()
    expect(after).not.toEqual(before)
    undo()
    expect(state()).toEqual(before)
    redo()
    expect(state()).toEqual(after)
  })

  it.each(ACTIONS)('undoes %s of a multi-selection in one step', (action) => {
    const all = ['a', 'b', 'c', 'd', 'e'].map((name) => add(name))
    const before = state()
    select(all[1], all[3])
    window.__canvasCommands.applyLayerAction(action)
    const after = state()
    expect(after).not.toEqual(before)
    undo()
    expect(state()).toEqual(before)
    redo()
    expect(state()).toEqual(after)
  })

  it('keeps frames and their contents together', () => {
    const back = add('back')
    const frame = add('frame', svg, true)
    const inner = add('inner', frame.clipGroup)
    add('sibling', frame.clipGroup)
    const front = add('front')
    const targets = [back, frame, inner, front]
    const history = [state()]
    for (let i = 0; i < 40; i += 1) {
      const before = JSON.stringify(state())
      window.__layerOrder[ACTIONS[(i * 7) % 4]](targets[(i * 5 + (i >> 2)) % 4])
      if (JSON.stringify(state()) !== before) history.push(state())
    }
    expect(history.length).toBeGreaterThan(10)
    for (const expected of history.slice(0, -1).reverse()) {
      undo()
      expect(state()).toEqual(expected)
    }
    for (const expected of history.slice(1)) {
      redo()
      expect(state()).toEqual(expected)
    }
  })

  it('records nothing when the shape is already there', () => {
    const [a, b] = [add('a'), add('b')]
    window.__layerOrder.bringToFront(a)
    const moved = state()
    window.__layerOrder.bringToFront(a)
    window.__layerOrder.bringForward(a)
    window.__layerOrder.sendToBack(b)
    expect(state()).toEqual(moved)
    undo()
    expect(state().drawn).toEqual(['a', 'b'])
  })
})

describe('undoing group changes (#398)', () => {
  it('undoes and redoes grouping', () => {
    const [a, b] = [add('a'), add('b')]
    a.groupId = 'old'
    select(a, b)
    expect(window.__canvasCommands.groupSelection()).toBe(2)
    const id = a.groupId
    expect(id).toMatch(/^g-/)
    expect(b.groupId).toBe(id)

    undo()
    expect([a.groupId, b.groupId]).toEqual(['old', null])
    redo()
    expect([a.groupId, b.groupId]).toEqual([id, id])
  })

  it('undoes and redoes ungrouping, including unselected group-mates', () => {
    const [a, b, c] = [add('a'), add('b'), add('c')]
    a.groupId = b.groupId = 'g1'
    c.groupId = 'g2'
    window.currentShape = a
    expect(window.__canvasCommands.ungroupSelection()).toBe(2)
    expect([a.groupId, b.groupId, c.groupId]).toEqual([null, null, 'g2'])
    undo()
    expect([a.groupId, b.groupId, c.groupId]).toEqual(['g1', 'g1', 'g2'])
    redo()
    expect([a.groupId, b.groupId, c.groupId]).toEqual([null, null, 'g2'])
  })

  it('does nothing without enough shapes or a group', () => {
    const a = add('a')
    select(a)
    expect(window.__canvasCommands.groupSelection()).toBe(0)
    expect(window.__canvasCommands.ungroupSelection()).toBe(0)
  })

  const root = resolve(import.meta.dirname, '../../../..')
  it.each([
    'src/hooks/useKeyboardShortcuts.js',
    'src/components/canvas/ContextMenu.jsx',
    'src/components/canvas/MultiSelectActions.jsx',
    'packages/lixsketch/src/EngineShortcuts.js',
    'packages/lixsketch/src/react/components/canvas/ContextMenu.jsx',
    'packages/lixsketch/src/react/components/canvas/MultiSelectActions.jsx',
  ])('%s uses the undoable commands', (file) => {
    const source = readFileSync(resolve(root, file), 'utf8')
    expect(source).toContain('__canvasCommands?.groupSelection()')
    expect(source).toContain('__canvasCommands?.ungroupSelection()')
    expect(source).not.toMatch(/\.groupId = /)
  })
})
