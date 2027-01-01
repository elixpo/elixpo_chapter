import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/tools/arrowTool.js', () => ({ cleanupAttachments: vi.fn() }))

function node(name) {
  return {
    name,
    children: [],
    parentNode: null,
    appendChild(child) {
      child.parentNode?.removeChild(child)
      this.children.push(child)
      child.parentNode = this
      return child
    },
    removeChild(child) {
      this.children = this.children.filter(candidate => candidate !== child)
      child.parentNode = null
      return child
    },
    remove() { this.parentNode?.removeChild(this) },
  }
}

const defs = node('defs')
const svgNode = node('svg')
svgNode.querySelector = selector => selector === 'defs' ? defs : null
svgNode.insertBefore = child => svgNode.appendChild(child)
svgNode.appendChild(defs)

globalThis.document = {
  addEventListener: vi.fn(),
  getElementById: () => null,
  createElementNS: (_namespace, name) => node(name),
}
globalThis.window = {}
globalThis.svg = svgNode
globalThis.shapes = []
globalThis.currentShape = null

const {
  clearUndoHistory,
  beginUndoBatch,
  captureFrameChildStates,
  endUndoBatch,
  pushCreateAction,
  pushDeleteAction,
  pushFrameAttachmentAction,
  pushTransformAction,
  pushAppearanceChangeAction,
  pushOptionsChangeAction,
  rebindUndoHistory,
  redo,
  setTextReferences,
  undo,
} = await import('../../src/core/UndoRedo.js')
const { Frame } = await import('../../src/shapes/Frame.js')
setTextReferences(null, null, svgNode)

function rectangle(id, x, y) {
  const group = node(`${id}-group`)
  svgNode.appendChild(group)
  return {
    shapeID: id,
    shapeName: 'rectangle',
    x,
    y,
    width: 40,
    height: 30,
    rotation: 0,
    group,
    parentFrame: null,
    draw: vi.fn(),
    removeSelection: vi.fn(),
  }
}

function frame(id) {
  const group = node(`${id}-group`)
  const clipGroup = node(`${id}-clip-group`)
  const clipPath = node(`${id}-clip-path`)
  svgNode.appendChild(group)
  svgNode.appendChild(clipGroup)
  defs.appendChild(clipPath)
  return {
    shapeID: id,
    shapeName: 'frame',
    x: 0,
    y: 0,
    width: 300,
    height: 200,
    rotation: 0,
    group,
    clipGroup,
    clipPath,
    containedShapes: [],
    draw: vi.fn(),
    updateClipPath: vi.fn(),
    removeSelection: vi.fn(),
    addShapeToFrame(shape) {
      if (!this.containedShapes.includes(shape)) this.containedShapes.push(shape)
      shape.parentFrame = this
      this.clipGroup.appendChild(shape.group)
    },
    removeShapeFromFrame(shape) {
      this.containedShapes = this.containedShapes.filter(candidate => candidate !== shape)
      shape.parentFrame = null
      svgNode.appendChild(shape.group)
    },
  }
}

function sceneState() {
  return shapes.map(shape => ({
    id: shape.shapeID,
    x: shape.x,
    y: shape.y,
    parent: shape.parentFrame?.shapeID || null,
  }))
}

describe('UndoRedo regressions for recent tools', () => {
  beforeEach(() => {
    clearUndoHistory()
    shapes.length = 0
    currentShape = null
    window.multiSelection = null
    for (const child of [...svgNode.children]) if (child !== defs) svgNode.removeChild(child)
    for (const child of [...defs.children]) defs.removeChild(child)
  })

  it('scales all three curved-line points when resizing from a moving frame corner', () => {
    const targetFrame = frame('frame')
    Object.assign(targetFrame, { x: 100, y: 80, width: 200, height: 100, updateContainedShapes: vi.fn() })
    const line = {
      shapeID: 'line',
      shapeName: 'line',
      startPoint: { x: 140, y: 100 },
      controlPoint: { x: 180, y: 120 },
      endPoint: { x: 260, y: 160 },
      group: node('line-group'),
      draw: vi.fn(),
    }
    targetFrame.addShapeToFrame(line)
    shapes.push(targetFrame, line)
    const initial = { x: 100, y: 80, width: 200, height: 100, rotation: 0 }

    Frame.prototype.handleResize.call(targetFrame, 0, { x: 0, y: 30 }, { x: 100, y: 80 }, initial)

    expect(targetFrame).toMatchObject({ x: 0, y: 30, width: 300, height: 150 })
    expect(line.startPoint).toEqual({ x: 60, y: 60 })
    expect(line.controlPoint).toEqual({ x: 120, y: 90 })
    expect(line.endPoint).toEqual({ x: 240, y: 150 })
  })

  it('restores the curved-line control point on frame transform undo and redo', () => {
    const targetFrame = frame('frame')
    const line = {
      shapeID: 'line',
      shapeName: 'line',
      startPoint: { x: 20, y: 30 },
      controlPoint: { x: 60, y: 40 },
      endPoint: { x: 100, y: 90 },
      group: node('line-group'),
      draw: vi.fn(),
    }
    targetFrame.addShapeToFrame(line)
    shapes.push(targetFrame, line)
    const before = {
      x: 0, y: 0, width: 300, height: 200, rotation: 0,
      containedShapes: captureFrameChildStates(targetFrame),
    }
    const after = { x: 0, y: 0, width: 600, height: 300, rotation: 0 }
    Object.assign(targetFrame, after)
    Object.assign(line.startPoint, { x: 40, y: 45 })
    Object.assign(line.controlPoint, { x: 120, y: 60 })
    Object.assign(line.endPoint, { x: 200, y: 135 })
    pushTransformAction(targetFrame, before, after)

    undo()
    expect(line.startPoint).toEqual({ x: 20, y: 30 })
    expect(line.controlPoint).toEqual({ x: 60, y: 40 })
    expect(line.endPoint).toEqual({ x: 100, y: 90 })

    redo()
    expect(line.startPoint).toEqual({ x: 40, y: 45 })
    expect(line.controlPoint).toEqual({ x: 120, y: 60 })
    expect(line.endPoint).toEqual({ x: 200, y: 135 })
  })

  it('removes and restores the text group while keeping the TextShape instance in the scene', () => {
    const group = node('text-group')
    svgNode.appendChild(group)
    const text = { shapeID: 'text-1', shapeName: 'text', group }
    shapes.push(text)
    pushCreateAction({ type: 'text', element: text, shapeName: 'text' })

    undo()
    expect(shapes).toEqual([])
    expect(group.parentNode).toBeNull()

    redo()
    expect(shapes).toEqual([text])
    expect(group.parentNode).toBe(svgNode)
    expect(svgNode.children).toEqual([defs, group])

    undo()
    redo()
    expect(shapes).toEqual([text])
    expect(svgNode.children).toEqual([defs, group])
  })

  it('still undoes and redoes text creation recorded as a raw SVG node', () => {
    const group = node('legacy-text')
    svgNode.appendChild(group)
    shapes.push(group)
    pushCreateAction({ type: 'text', element: group })

    undo()
    expect(shapes).toEqual([])
    expect(group.parentNode).toBeNull()

    redo()
    expect(shapes).toEqual([group])
    expect(group.parentNode).toBe(svgNode)
  })

  it('restores frame creation and its initial attachments as one action', () => {
    const child = rectangle('child', 20, 30)
    const targetFrame = frame('frame')
    shapes.push(child, targetFrame)
    targetFrame.addShapeToFrame(child)
    const created = sceneState()
    pushCreateAction(targetFrame, { frameCreation: true, containedShapes: [child] })

    undo()
    expect(sceneState()).toEqual([{ id: 'child', x: 20, y: 30, parent: null }])

    redo()
    expect(sceneState()).toEqual(created)
    expect(targetFrame.containedShapes).toEqual([child])
    expect(child.group.parentNode).toBe(targetFrame.clipGroup)
  })

  it('undoes and redoes both new and fallback frame attachments', () => {
    const child = rectangle('child', 20, 30)
    const oldFrame = frame('old-frame')
    const newFrame = frame('new-frame')
    shapes.push(child, oldFrame, newFrame)
    oldFrame.addShapeToFrame(child)
    oldFrame.removeShapeFromFrame(child)
    newFrame.addShapeToFrame(child)
    pushFrameAttachmentAction(newFrame, child, 'attach', oldFrame)

    undo()
    expect(child.parentFrame).toBe(oldFrame)
    expect(oldFrame.containedShapes).toEqual([child])
    expect(newFrame.containedShapes).toEqual([])

    redo()
    expect(child.parentFrame).toBe(newFrame)
    expect(newFrame.containedShapes).toEqual([child])
    expect(oldFrame.containedShapes).toEqual([])
  })

  it('undoes and redoes an initial attachment from the canvas', () => {
    const child = rectangle('child', 20, 30)
    const targetFrame = frame('frame')
    shapes.push(child, targetFrame)
    targetFrame.addShapeToFrame(child)
    pushFrameAttachmentAction(targetFrame, child, 'attach')

    undo()
    expect(child.parentFrame).toBeNull()
    expect(child.group.parentNode).toBe(svgNode)

    redo()
    expect(child.parentFrame).toBe(targetFrame)
    expect(child.group.parentNode).toBe(targetFrame.clipGroup)
  })

  it('returns lasso-moved shapes to the exact before and after states', () => {
    const first = rectangle('first', 10, 15)
    const second = rectangle('second', 80, 45)
    shapes.push(first, second)
    const before = sceneState()
    const moves = [
      [first, { x: 10, y: 15, width: 40, height: 30, rotation: 0 }, { x: 35, y: 55, width: 40, height: 30, rotation: 0 }],
      [second, { x: 80, y: 45, width: 40, height: 30, rotation: 0 }, { x: 105, y: 85, width: 40, height: 30, rotation: 0 }],
    ]
    const batch = beginUndoBatch()
    for (const [shape, oldState, newState] of moves) {
      Object.assign(shape, newState)
      pushTransformAction(shape, oldState, newState)
    }
    endUndoBatch(batch, 'lasso-move')
    const after = sceneState()

    undo()
    expect(sceneState()).toEqual(before)

    redo()
    expect(sceneState()).toEqual(after)
  })

  it('keeps local undo attached after a collaboration scene reload', () => {
    const original = rectangle('shared-shape', 10, 15)
    shapes.push(original)
    original.x = 80
    pushTransformAction(
      original,
      { x: 10, y: 15, width: 40, height: 30, rotation: 0 },
      { x: 80, y: 15, width: 40, height: 30, rotation: 0 },
    )

    const reloaded = rectangle('shared-shape', 80, 15)
    shapes.splice(0, 1, reloaded)
    rebindUndoHistory(shapes)
    undo()

    expect(reloaded.x).toBe(10)
    expect(original.x).toBe(80)
  })

  it('restores lasso-deleted shapes in their exact z-order and redoes deletion', () => {
    const first = rectangle('first', 10, 15)
    const second = rectangle('second', 80, 45)
    shapes.push(first, second)
    const before = sceneState()
    const batch = beginUndoBatch()
    for (const target of [second, first]) {
      const index = shapes.indexOf(target)
      shapes.splice(index, 1)
      target.group.remove()
      pushDeleteAction(target, { shapeIndex: index })
    }
    endUndoBatch(batch, 'lasso-delete')
    expect(shapes).toEqual([])

    undo()
    expect(sceneState()).toEqual(before)

    redo()
    expect(shapes).toEqual([])
  })

  it('restores frame membership and geometry for one batched lasso move', () => {
    const child = rectangle('child', 20, 30)
    const sibling = rectangle('sibling', 140, 60)
    const targetFrame = frame('target-frame')
    shapes.push(child, sibling, targetFrame)
    const oldState = { x: 20, y: 30, width: 40, height: 30, rotation: 0, parentFrame: null }
    const newState = { x: 90, y: 110, width: 40, height: 30, rotation: 0, parentFrame: targetFrame }
    const siblingOldState = { x: 140, y: 60, width: 40, height: 30, rotation: 0, parentFrame: null }
    const siblingNewState = { x: 170, y: 100, width: 40, height: 30, rotation: 0, parentFrame: null }

    const batch = beginUndoBatch()
    Object.assign(child, newState)
    targetFrame.addShapeToFrame(child)
    pushTransformAction(child, oldState, newState)
    Object.assign(sibling, siblingNewState)
    pushTransformAction(sibling, siblingOldState, siblingNewState)
    const groupedAction = endUndoBatch(batch, 'lasso-move')
    expect(groupedAction.actions.map(action => action.type)).toEqual(['transform', 'transform'])
    expect(groupedAction.actions[0].oldPos).toMatchObject({ x: 20, y: 30 })

    undo()
    expect(child.x).toBe(20)
    expect(child.y).toBe(30)
    expect(child.parentFrame).toBeNull()
    expect(child.group.parentNode).toBe(svgNode)
    expect(sibling.x).toBe(140)
    expect(sibling.y).toBe(60)

    redo()
    expect(child.x).toBe(90)
    expect(child.y).toBe(110)
    expect(child.parentFrame).toBe(targetFrame)
    expect(child.group.parentNode).toBe(targetFrame.clipGroup)
    expect(sibling.x).toBe(170)
    expect(sibling.y).toBe(100)
  })

  it('restores a batched deleted child to its frame index', () => {
    const first = rectangle('first', 10, 15)
    const second = rectangle('second', 80, 45)
    const targetFrame = frame('target-frame')
    shapes.push(first, second, targetFrame)
    targetFrame.addShapeToFrame(first)
    targetFrame.addShapeToFrame(second)

    const batch = beginUndoBatch()
    for (const target of [second, first]) {
      const shapeIndex = shapes.indexOf(target)
      const frameIndex = targetFrame.containedShapes.indexOf(target)
      targetFrame.removeShapeFromFrame(target)
      shapes.splice(shapeIndex, 1)
      target.group.remove()
      pushDeleteAction(target, { shapeIndex, parentFrame: targetFrame, frameIndex })
    }
    endUndoBatch(batch, 'lasso-delete')

    undo()
    expect(targetFrame.containedShapes).toEqual([first, second])
    expect(first.parentFrame).toBe(targetFrame)
    expect(second.parentFrame).toBe(targetFrame)

    redo()
    expect(targetFrame.containedShapes).toEqual([])
    expect(shapes).toEqual([targetFrame])
  })

  it('restores exact child geometry when a Mermaid frame is transformed', () => {
    const child = rectangle('child', 20, 30)
    const connector = {
      shapeID: 'connector',
      shapeName: 'arrow',
      startPoint: { x: 40, y: 60 },
      endPoint: { x: 180, y: 140 },
      controlPoint1: { x: 80, y: 70 },
      controlPoint2: { x: 140, y: 130 },
      rotation: 0,
      group: node('connector-group'),
      draw: vi.fn(),
    }
    svgNode.appendChild(connector.group)
    const targetFrame = frame('mermaid-frame')
    targetFrame.addShapeToFrame(child)
    targetFrame.addShapeToFrame(connector)
    shapes.push(targetFrame, child, connector)

    const oldFrame = {
      x: targetFrame.x,
      y: targetFrame.y,
      width: targetFrame.width,
      height: targetFrame.height,
      rotation: targetFrame.rotation,
      containedShapes: captureFrameChildStates(targetFrame),
    }

    Object.assign(targetFrame, { x: 50, y: 40, width: 500, height: 360, rotation: 18 })
    Object.assign(child, { x: 85, y: 95, width: 75, height: 54, rotation: 18 })
    connector.startPoint = { x: 110, y: 150 }
    connector.endPoint = { x: 360, y: 280 }
    connector.controlPoint1 = { x: 180, y: 170 }
    connector.controlPoint2 = { x: 300, y: 250 }
    const newFrame = { x: 50, y: 40, width: 500, height: 360, rotation: 18 }
    pushTransformAction(targetFrame, oldFrame, newFrame)

    undo()
    expect(child).toMatchObject({ x: 20, y: 30, width: 40, height: 30, rotation: 0 })
    expect(connector.startPoint).toEqual({ x: 40, y: 60 })
    expect(connector.endPoint).toEqual({ x: 180, y: 140 })
    expect(connector.controlPoint1).toEqual({ x: 80, y: 70 })
    expect(connector.controlPoint2).toEqual({ x: 140, y: 130 })

    redo()
    expect(child).toMatchObject({ x: 85, y: 95, width: 75, height: 54, rotation: 18 })
    expect(connector.startPoint).toEqual({ x: 110, y: 150 })
    expect(connector.endPoint).toEqual({ x: 360, y: 280 })
  })

  it('undoes and redoes a Mermaid placement as one frame-owned batch', () => {
    const targetFrame = frame('mermaid-frame')
    const first = rectangle('first', 20, 30)
    const second = rectangle('second', 120, 130)
    shapes.push(targetFrame)
    const batch = beginUndoBatch()
    pushCreateAction(targetFrame, { frameCreation: true, containedShapes: [] })
    for (const child of [first, second]) {
      shapes.push(child)
      targetFrame.addShapeToFrame(child)
      pushCreateAction(child)
    }
    endUndoBatch(batch, 'mermaid-flowchart-create')

    undo()
    expect(shapes).toEqual([])

    redo()
    expect(shapes).toEqual([targetFrame, first, second])
    expect(targetFrame.containedShapes).toEqual([first, second])
    expect(first.group.parentNode).toBe(targetFrame.clipGroup)
    expect(second.group.parentNode).toBe(targetFrame.clipGroup)
  })
})

describe('appearance undo', () => {
  beforeEach(() => {
    clearUndoHistory()
    shapes.length = 0
  })

  it('undoes and redoes an opacity + edges change as one step', () => {
    const shape = rectangle('appearance', 0, 0)
    shape.opacity = 1
    shape.edges = 'sharp'
    const before = { opacity: 1, edges: 'sharp' }
    shape.opacity = 0.3
    shape.edges = 'round'
    pushAppearanceChangeAction(shape, before)

    undo()
    expect(shape.opacity).toBe(1)
    expect(shape.edges).toBe('sharp')
    expect(shape.draw).toHaveBeenCalled()

    redo()
    expect(shape.opacity).toBe(0.3)
    expect(shape.edges).toBe('round')
  })

  it('records nothing when the appearance did not change', () => {
    const shape = rectangle('same', 0, 0)
    shape.opacity = 0.5
    pushAppearanceChangeAction(shape, { opacity: 0.5, edges: 'sharp' })
    undo()
    expect(shape.opacity).toBe(0.5)
  })

  it('batches a multi-selection change into a single undo', () => {
    const a = rectangle('a', 0, 0)
    const b = rectangle('b', 50, 0)
    for (const s of [a, b]) { s.opacity = 1; s.edges = 'sharp' }
    const batch = beginUndoBatch()
    for (const s of [a, b]) {
      s.opacity = 0.2
      pushAppearanceChangeAction(s, { opacity: 1, edges: 'sharp' })
    }
    endUndoBatch(batch, 'appearance')
    undo()
    expect([a.opacity, b.opacity]).toEqual([1, 1])
    redo()
    expect([a.opacity, b.opacity]).toEqual([0.2, 0.2])
  })
})

describe('selection after undo and redo (#397)', () => {
  let selection

  const place = (...added) => {
    const batch = beginUndoBatch()
    for (const shape of added) {
      shapes.push(shape)
      pushCreateAction(shape)
    }
    endUndoBatch(batch, 'duplicate')
  }
  const select = (...selected) => {
    for (const shape of selected) {
      shape.isSelected = true
      selection.selectedShapes.add(shape)
    }
  }

  beforeEach(() => {
    clearUndoHistory()
    shapes.length = 0
    globalThis.currentShape = null
    globalThis.disableAllSideBars = vi.fn()
    selection = { selectedShapes: new Set(), updateControls: vi.fn() }
    window.multiSelection = selection
    return () => {
      delete window.multiSelection
      delete globalThis.disableAllSideBars
      globalThis.currentShape = null
    }
  })

  it('deselects duplicated shapes that undo removes', () => {
    const copies = [rectangle('a', 0, 0), rectangle('b', 50, 0)]
    place(...copies)
    select(...copies)
    undo()
    expect(shapes).toEqual([])
    expect([...selection.selectedShapes]).toEqual([])
    expect(copies.map(shape => shape.isSelected)).toEqual([false, false])
    expect(selection.updateControls).toHaveBeenCalled()
    expect(disableAllSideBars).toHaveBeenCalled()
  })

  it('keeps the shapes that are still on the canvas selected', () => {
    const kept = rectangle('kept', 0, 0)
    const copy = rectangle('copy', 50, 0)
    place(kept)
    place(copy)
    select(kept, copy)
    undo()
    expect([...selection.selectedShapes]).toEqual([kept])
    expect(kept.isSelected).toBe(true)
    expect(kept.removeSelection).not.toHaveBeenCalled()
    expect(disableAllSideBars).not.toHaveBeenCalled()
  })

  it('clears a single selected shape that undo removes', () => {
    const copy = rectangle('copy', 0, 0)
    place(copy)
    copy.isSelected = true
    globalThis.currentShape = copy
    undo()
    expect(currentShape).toBe(null)
    expect(copy.removeSelection).toHaveBeenCalled()
  })

  it('keeps a shape that is still being drawn', () => {
    place(rectangle('placed', 0, 0))
    const drawing = rectangle('drawing', 50, 0)
    globalThis.currentShape = drawing
    undo()
    expect(currentShape).toBe(drawing)
    expect(drawing.removeSelection).not.toHaveBeenCalled()
  })

  it('deselects a shape that redo deletes again', () => {
    const shape = rectangle('shape', 0, 0)
    pushDeleteAction(shape, { shapeIndex: 0 })
    undo()
    select(shape)
    redo()
    expect(shapes).toEqual([])
    expect([...selection.selectedShapes]).toEqual([])
  })

  it('leaves the selection alone when nothing was removed', () => {
    const shape = rectangle('shape', 0, 0)
    place(shape)
    pushAppearanceChangeAction(Object.assign(shape, { opacity: 0.2, edges: 'sharp' }), { opacity: 1, edges: 'sharp' })
    select(shape)
    globalThis.currentShape = shape
    undo()
    expect([...selection.selectedShapes]).toEqual([shape])
    expect(currentShape).toBe(shape)
  })
})

describe('arrowhead undo', () => {
  beforeEach(() => clearUndoHistory())

  it('restores both heads from an options snapshot, including legacy snapshots', () => {
    const arrow = { shapeName: 'arrow', options: { stroke: '#000' }, startArrowhead: 'none', endArrowhead: 'arrow', arrowOutlineStyle: 'solid', draw: vi.fn() }
    const before = { ...arrow.options, arrowOutlineStyle: 'solid', startArrowhead: 'none', endArrowhead: 'arrow' }
    arrow.startArrowhead = 'bar'
    arrow.endArrowhead = 'diamond'
    pushOptionsChangeAction(arrow, before, { ...arrow.options, arrowOutlineStyle: 'solid', startArrowhead: 'bar', endArrowhead: 'diamond' })
    undo()
    expect([arrow.startArrowhead, arrow.endArrowhead]).toEqual(['none', 'arrow'])
    expect(arrow.options).not.toHaveProperty('startArrowhead')
    redo()
    expect([arrow.startArrowhead, arrow.endArrowhead]).toEqual(['bar', 'diamond'])

    // Snapshots written before start/end heads only had arrowHeadStyle.
    pushOptionsChangeAction(arrow, { stroke: '#000', arrowHeadStyle: 'solid' }, { stroke: '#000', startArrowhead: 'bar', endArrowhead: 'diamond' })
    undo()
    expect([arrow.startArrowhead, arrow.endArrowhead]).toEqual(['none', 'triangle'])
  })
})

describe('line arrowhead undo', () => {
  beforeEach(() => clearUndoHistory())

  it('restores line heads from options snapshots', () => {
    const line = { shapeName: 'line', options: { stroke: '#000' }, startArrowhead: 'none', endArrowhead: 'none', draw: vi.fn() }
    const before = { stroke: '#000', startArrowhead: 'none', endArrowhead: 'none' }
    line.endArrowhead = 'arrow'
    pushOptionsChangeAction(line, before, { stroke: '#000', startArrowhead: 'none', endArrowhead: 'arrow' })
    undo()
    expect(line.endArrowhead).toBe('none')
    expect(line.options).toEqual({ stroke: '#000' })
    redo()
    expect(line.endArrowhead).toBe('arrow')
  })
})

describe('undo/redo keyboard shortcuts', () => {
  const keydown = document.addEventListener.mock.calls.find(([type]) => type === 'keydown')?.[1]

  function event(overrides = {}) {
    return {
      key: 'z',
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      target: { tagName: 'DIV', isContentEditable: false },
      preventDefault: vi.fn(),
      ...overrides,
    }
  }

  beforeEach(() => {
    clearUndoHistory()
    shapes.length = 0
    currentShape = null
    window.multiSelection = null
  })

  function createdShape() {
    const shape = rectangle('shortcut-shape', 10, 20)
    shapes.push(shape)
    pushCreateAction(shape)
    return shape
  }

  it('undoes the canvas on Ctrl+Z', () => {
    createdShape()
    const e = event()
    keydown(e)
    expect(e.preventDefault).toHaveBeenCalled()
    expect(shapes).toHaveLength(0)
  })

  it('undoes exactly one action for a single keyboard event', () => {
    const first = createdShape()
    createdShape()

    keydown(event())

    expect(shapes).toHaveLength(1)
    expect(shapes[0]).toBe(first)
  })

  it('supports Cmd+Z and Cmd+Shift+Z', () => {
    const shape = createdShape()

    keydown(event({ ctrlKey: false, metaKey: true }))
    expect(shapes).toHaveLength(0)

    keydown(event({ key: 'Z', ctrlKey: false, metaKey: true, shiftKey: true }))
    expect(shapes).toEqual([shape])
  })

  it('leaves Ctrl+Z to native text undo inside a textarea', () => {
    createdShape()
    const e = event({ target: { tagName: 'TEXTAREA', isContentEditable: false } })
    keydown(e)
    expect(e.preventDefault).not.toHaveBeenCalled()
    expect(shapes).toHaveLength(1)
  })

  it('undoes the canvas on Ctrl+Z from a range input', () => {
    createdShape()
    const e = event({ target: { tagName: 'INPUT', type: 'range', isContentEditable: false } })
    keydown(e)
    expect(e.preventDefault).toHaveBeenCalled()
    expect(shapes).toHaveLength(0)
  })

  it.each(['checkbox', 'color'])('undoes the canvas on Ctrl+Z from an %s input', (type) => {
    createdShape()
    const e = event({ target: { tagName: 'INPUT', type, isContentEditable: false } })
    keydown(e)
    expect(e.preventDefault).toHaveBeenCalled()
    expect(shapes).toHaveLength(0)
  })

  it('leaves Ctrl+Z to native text undo inside a text input', () => {
    createdShape()
    const e = event({ target: { tagName: 'INPUT', type: 'text', isContentEditable: false } })
    keydown(e)
    expect(e.preventDefault).not.toHaveBeenCalled()
    expect(shapes).toHaveLength(1)
  })

  it('leaves Ctrl+Z to native text undo inside a contenteditable', () => {
    createdShape()
    const e = event({ target: { tagName: 'DIV', isContentEditable: true } })
    keydown(e)
    expect(e.preventDefault).not.toHaveBeenCalled()
    expect(shapes).toHaveLength(1)
  })

  it('redoes on Ctrl+Shift+Z even though the key is uppercase', () => {
    createdShape()
    keydown(event())
    expect(shapes).toHaveLength(0)
    const e = event({ key: 'Z', shiftKey: true })
    keydown(e)
    expect(e.preventDefault).toHaveBeenCalled()
    expect(shapes).toHaveLength(1)
  })

  it('still redoes on Ctrl+Y', () => {
    createdShape()
    keydown(event())
    const e = event({ key: 'y' })
    keydown(e)
    expect(e.preventDefault).toHaveBeenCalled()
    expect(shapes).toHaveLength(1)
  })

  it('does not hijack Ctrl+Shift+Z inside a text field', () => {
    createdShape()
    keydown(event())
    const e = event({ key: 'Z', shiftKey: true, target: { tagName: 'TEXTAREA', isContentEditable: false } })
    keydown(e)
    expect(e.preventDefault).not.toHaveBeenCalled()
    expect(shapes).toHaveLength(0)
  })
})
