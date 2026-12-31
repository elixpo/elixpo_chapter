import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installGlobals, modules, uninstallGlobals } from '../helpers/mockShapes.js'

const undoMocks = {
  beginUndoBatch: vi.fn(() => []),
  endUndoBatch: vi.fn(),
  pushCreateAction: vi.fn(),
  clearUndoHistory: vi.fn(),
  pushCanvasResetAction: vi.fn(),
}

vi.mock('../../src/core/UndoRedo.js', () => undoMocks)

function attachedPointFor(attachment) {
  const { shape, side, offset = { x: 0, y: 0 } } = attachment
  const ox = offset?.x || 0
  const oy = offset?.y || 0
  if (side === 'right') return { x: shape.x + shape.width + ox, y: shape.y + shape.height / 2 + oy }
  if (side === 'left') return { x: shape.x + ox, y: shape.y + shape.height / 2 + oy }
  if (side === 'top') return { x: shape.x + shape.width / 2 + ox, y: shape.y + oy }
  return { x: shape.x + shape.width / 2 + ox, y: shape.y + shape.height + oy }
}

class MockRect extends modules.Rectangle.Rectangle {
  draw() {}
  move(dx, dy) {
    this.x += dx
    this.y += dy
    this.updateAttachedArrows()
  }
  updateAttachedArrows() {
    for (const shape of globalThis.shapes || []) {
      if (shape?.shapeName === 'arrow' && (shape.attachedToStart?.shape === this || shape.attachedToEnd?.shape === this)) {
        shape.updateAttachments()
      }
    }
  }
}

class MockArrow extends modules.Arrow.Arrow {
  updateAttachments() {
    if (this.attachedToStart?.shape) {
      this.startPoint = attachedPointFor(this.attachedToStart)
    }
    if (this.attachedToEnd?.shape) {
      this.endPoint = attachedPointFor(this.attachedToEnd)
    }
    this.draw()
  }
}

vi.mock('../../src/shapes/Rectangle.js', () => ({ Rectangle: MockRect }))
vi.mock('../../src/shapes/Circle.js', async () => modules.Circle)
vi.mock('../../src/shapes/Line.js', async () => modules.Line)
vi.mock('../../src/shapes/Arrow.js', () => ({ Arrow: MockArrow }))
vi.mock('../../src/shapes/FreehandStroke.js', async () => modules.FreehandStroke)
vi.mock('../../src/shapes/Frame.js', async () => modules.Frame)
vi.mock('../../src/shapes/TextShape.js', async () => modules.TextShape)
vi.mock('../../src/shapes/CodeShape.js', async () => modules.CodeShape)
vi.mock('../../src/shapes/IconShape.js', async () => modules.IconShape)
vi.mock('../../src/shapes/ImageShape.js', async () => modules.ImageShape)

const copyPaste = await import('../../src/core/CopyPaste.js')

describe('CopyPaste arrow binding preservation', () => {
  beforeEach(() => {
    const svg = installGlobals(vi)
    svg.viewBox = { baseVal: { x: 0, y: 0, width: 900, height: 600 } }
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 600 })
    globalThis.document.getElementById = (id) => (id === 'freehand-canvas' ? svg : null)
    globalThis.shapes = globalThis.window.shapes
    globalThis.currentShape = null
    globalThis.window.multiSelection = {
      selectedShapes: new Set(),
      clearSelection() { this.selectedShapes.clear() },
      addShape(shape) {
        this.selectedShapes.add(shape)
        shape.isSelected = true
      },
      updateControls: vi.fn(),
    }
  })

  afterEach(() => {
    delete globalThis.shapes
    delete globalThis.currentShape
    uninstallGlobals()
  })

  it('preserves and remaps start/end arrow bindings on duplicateSelected regardless of order', () => {
    const rectA = new MockRect(100, 100, 80, 40, {})
    const rectB = new MockRect(300, 100, 80, 40, {})
    const arrow = new MockArrow({ x: 180, y: 125 }, { x: 300, y: 115 }, {})
    arrow.attachedToStart = { shape: rectA, side: 'right', offset: { x: 0, y: 5 } }
    arrow.attachedToEnd = { shape: rectB, side: 'left', offset: { x: 0, y: -5 } }
    globalThis.shapes.push(arrow, rectA, rectB)

    // Intentionally select arrow before rectB so restoration cannot depend on array order.
    globalThis.window.multiSelection.addShape(arrow)
    globalThis.window.multiSelection.addShape(rectA)
    globalThis.window.multiSelection.addShape(rectB)

    const created = copyPaste.duplicateSelected({ offsetX: 10, offsetY: 10 })
    expect(created).toHaveLength(3)
    const [dupArrow, dupA, dupB] = created

    expect(dupArrow.attachedToStart).toEqual({
      shape: dupA,
      side: 'right',
      offset: { x: 0, y: 5 },
    })
    expect(dupArrow.attachedToEnd).toEqual({
      shape: dupB,
      side: 'left',
      offset: { x: 0, y: -5 },
    })
    expect(arrow.attachedToStart.shape).toBe(rectA)
    expect(arrow.attachedToEnd.shape).toBe(rectB)

    // Moving the duplicated source box updates only the duplicated arrow.
    dupA.move(50, 25)
    expect(dupArrow.startPoint).toEqual({ x: 240, y: 160 })
    expect(arrow.startPoint).toEqual({ x: 180, y: 125 })
  })

  it('preserves group membership with a new groupId when duplicating', () => {
    const rectA = new MockRect(100, 100, 80, 40, {})
    const rectB = new MockRect(300, 100, 80, 40, {})

    rectA.groupId = 'original-group'
    rectB.groupId = 'original-group'

    globalThis.shapes.push(rectA, rectB)

    globalThis.window.multiSelection.addShape(rectA)
    globalThis.window.multiSelection.addShape(rectB)

    const created = copyPaste.duplicateSelected({ offsetX: 10, offsetY: 10 })
    const [dupA, dupB] = created

    expect(dupA.groupId).toBe(dupB.groupId)
    expect(dupA.groupId).not.toBe('original-group')
    expect(rectA.groupId).toBe('original-group')
    expect(rectB.groupId).toBe('original-group')
  })

  it('preserves group membership with independent IDs across multiple pastes', () => {
    const rectA = new MockRect(100, 100, 80, 40, {})
    const rectB = new MockRect(300, 100, 80, 40, {})

    rectA.groupId = 'original-group'
    rectB.groupId = 'original-group'

    globalThis.shapes.push(rectA, rectB)

    globalThis.window.multiSelection.addShape(rectA)
    globalThis.window.multiSelection.addShape(rectB)

    expect(copyPaste.copySelected()).toBe(true)

    expect(copyPaste.pasteClipboard()).toBe(true)
    const firstPaste = [...globalThis.window.multiSelection.selectedShapes]

    expect(copyPaste.pasteClipboard()).toBe(true)
    const secondPaste = [...globalThis.window.multiSelection.selectedShapes]

    const [firstA, firstB] = firstPaste
    const [secondA, secondB] = secondPaste

    expect(firstA.groupId).toBe(firstB.groupId)
    expect(secondA.groupId).toBe(secondB.groupId)
    expect(firstA.groupId).not.toBe('original-group')
    expect(secondA.groupId).not.toBe('original-group')
    expect(firstA.groupId).not.toBe(secondA.groupId)

    expect(rectA.groupId).toBe('original-group')
    expect(rectB.groupId).toBe('original-group')
  })

  it('keeps pasted groups independently bound across multiple pasteClipboard calls', () => {
    const rectA = new MockRect(40, 50, 80, 40, {})
    const rectB = new MockRect(220, 50, 80, 40, {})
    const arrow = new MockArrow({ x: 120, y: 70 }, { x: 220, y: 70 }, {})
    arrow.attachedToStart = { shape: rectA, side: 'right', offset: { x: 0, y: 0 } }
    arrow.attachedToEnd = { shape: rectB, side: 'left', offset: { x: 0, y: 0 } }
    globalThis.shapes.push(rectA, rectB, arrow)

    globalThis.window.multiSelection.addShape(rectA)
    globalThis.window.multiSelection.addShape(rectB)
    globalThis.window.multiSelection.addShape(arrow)

    expect(copyPaste.copySelected()).toBe(true)
    expect(copyPaste.pasteClipboard()).toBe(true)
    const firstPaste = [...globalThis.window.multiSelection.selectedShapes]
    expect(copyPaste.pasteClipboard()).toBe(true)
    const secondPaste = [...globalThis.window.multiSelection.selectedShapes]

    const [p1A, p1B, p1Arrow] = firstPaste
    const [p2A, p2B, p2Arrow] = secondPaste

    expect(p1Arrow.attachedToStart.shape).toBe(p1A)
    expect(p1Arrow.attachedToEnd.shape).toBe(p1B)
    expect(p2Arrow.attachedToStart.shape).toBe(p2A)
    expect(p2Arrow.attachedToEnd.shape).toBe(p2B)
    expect(p1A).not.toBe(p2A)
  })

  it('remaps arrow bindings inside duplicated frames', () => {
    const rectA = new MockRect(40, 60, 80, 40, {})
    const rectB = new MockRect(200, 60, 80, 40, {})
    const arrow = new MockArrow({ x: 120, y: 80 }, { x: 200, y: 80 }, {})
    arrow.attachedToStart = { shape: rectA, side: 'right', offset: { x: 0, y: 0 } }
    arrow.attachedToEnd = { shape: rectB, side: 'left', offset: { x: 0, y: 0 } }

    const frame = new modules.Frame.Frame(10, 20, 320, 180, { frameName: 'Flow' })
    frame.addShapeToFrame(rectA)
    frame.addShapeToFrame(rectB)
    frame.addShapeToFrame(arrow)
    globalThis.shapes.push(frame, rectA, rectB, arrow)

    globalThis.window.multiSelection.addShape(frame)

    const [dupFrame] = copyPaste.duplicateSelected({ offsetX: 25, offsetY: 35 })
    expect(dupFrame.containedShapes).toHaveLength(3)
    const [dupA, dupB, dupArrow] = dupFrame.containedShapes

    expect(dupArrow.attachedToStart.shape).toBe(dupA)
    expect(dupArrow.attachedToEnd.shape).toBe(dupB)

    dupB.move(40, 0)
    expect(dupArrow.endPoint).toEqual({ x: 265, y: 115 })
    expect(arrow.endPoint).toEqual({ x: 200, y: 80 })
  })

  it('leaves ends unbound when target shape was not part of the copied selection', () => {
    const rectA = new MockRect(100, 100, 80, 40, {})
    const rectB = new MockRect(300, 100, 80, 40, {})
    const arrow = new MockArrow({ x: 180, y: 120 }, { x: 300, y: 120 }, {})
    arrow.attachedToStart = { shape: rectA, side: 'right', offset: { x: 0, y: 0 } }
    arrow.attachedToEnd = { shape: rectB, side: 'left', offset: { x: 0, y: 0 } }
    globalThis.shapes.push(rectA, rectB, arrow)

    globalThis.window.multiSelection.addShape(rectA)
    globalThis.window.multiSelection.addShape(arrow)

    const created = copyPaste.duplicateSelected({ offsetX: 15, offsetY: 15 })
    const [dupA, dupArrow] = created

    expect(dupArrow.attachedToStart.shape).toBe(dupA)
    expect(dupArrow.attachedToEnd).toBeNull()
  })


  it('preserves arrow labels when duplicating and pasting', () => {
    const arrow = new MockArrow(
      { x: 100, y: 100 },
      { x: 300, y: 150 },
      {
        label: 'Approved',
        labelColor: '#ff8800',
        labelFontSize: 18,
        labelBg: false,
        labelOffsetY: 8,
      }
    )

    globalThis.shapes.push(arrow)
    globalThis.window.multiSelection.addShape(arrow)

    const [duplicate] = copyPaste.duplicateSelected({ offsetX: 10, offsetY: 10 })

    expect(duplicate.options).toMatchObject({
      label: 'Approved',
      labelColor: '#ff8800',
      labelFontSize: 18,
      labelBg: false,
      labelOffsetY: 8,
    })

    globalThis.window.multiSelection.clearSelection()
    arrow.isSelected = false
    globalThis.window.multiSelection.addShape(arrow)

    expect(copyPaste.copySelected()).toBe(true)
    expect(copyPaste.pasteClipboard()).toBe(true)

    const pasted = globalThis.shapes.at(-1)

    expect(pasted.options).toMatchObject({
      label: 'Approved',
      labelColor: '#ff8800',
      labelFontSize: 18,
      labelBg: false,
      labelOffsetY: 8,
    })
  })

})
