import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyLayerAction,
  applyStyleToShape,
  copyStyles,
  editSelectedLabel,
  extractStyle,
  getSelectionTargets,
  layerActionForShortcut,
  nudgeDeltaForKey,
  nudgeSelection,
  pasteStyles,
  resetStyleClipboard,
  setSelectionAppearance,
  beginAppearanceEdit,
  previewAppearance,
  commitAppearanceEdit,
  alignSelection,
  distributeSelection,
  flipSelection,
  ALIGN_MODES,
  DISTRIBUTE_AXES,
} from '../../src/core/CanvasCommands.js'
import { ALIGN_BUTTONS, DISTRIBUTE_BUTTONS } from '../../src/core/AlignDistributeMeta.js'
import { getNextShapeOpacity, setNextShapeOpacity } from '../../src/core/ShapeAppearance.js'

function shape(id, extra = {}) {
  return {
    shapeID: id,
    shapeName: 'rectangle',
    x: 0,
    y: 0,
    isSelected: true,
    options: { stroke: '#1e1e1e', strokeWidth: 2, fill: 'transparent', fillStyle: 'none', roughness: 1.5 },
    move: vi.fn(function move(dx, dy) { this.x += dx; this.y += dy }),
    draw: vi.fn(),
    ...extra,
  }
}

function fakeWindow({ selected = [], current = null, shapes = [] } = {}) {
  const undo = []
  return {
    undo,
    shapes,
    currentShape: current,
    multiSelection: {
      selectedShapes: new Set(selected),
      updateControls: vi.fn(),
      _captureShapeState: (s) => ({ x: s.x, y: s.y }),
    },
    beginUndoBatch: () => ({ startIndex: undo.length }),
    endUndoBatch: vi.fn(),
    pushTransformAction: (s, before, after) => undo.push({ type: 'transform', s, before, after }),
    pushOptionsChangeAction: (s, before, after) => undo.push({ type: 'options', s, before, after }),
    pushAppearanceChangeAction: (s, before, after) => undo.push({ type: 'appearance', s, before, after }),
    pushLabelChangeAction: (s, before, after) => undo.push({ type: 'label', s, before, after }),
  }
}

beforeEach(() => resetStyleClipboard())

describe('selection targets', () => {
  it('prefers the multi-selection, then the current shape', () => {
    const a = shape('a')
    const b = shape('b')
    expect(getSelectionTargets(fakeWindow({ selected: [a, b], current: a }))).toEqual([a, b])
    expect(getSelectionTargets(fakeWindow({ current: a }))).toEqual([a])
    expect(getSelectionTargets(fakeWindow({ current: shape('c', { isSelected: false }) }))).toEqual([])
  })
})

describe('arrow key nudge', () => {
  it('moves 1px, or 10px with Shift', () => {
    expect(nudgeDeltaForKey('ArrowLeft')).toEqual({ dx: -1, dy: 0 })
    expect(nudgeDeltaForKey('ArrowDown', true)).toEqual({ dx: 0, dy: 10 })
    expect(nudgeDeltaForKey('a')).toBeNull()
  })

  it('moves every selected shape once and records undo', () => {
    const a = shape('a')
    const b = shape('b', { x: 5 })
    const win = fakeWindow({ selected: [a, b] })
    expect(nudgeSelection(10, 0, win)).toBe(2)
    expect(a.x).toBe(10)
    expect(b.x).toBe(15)
    expect(win.undo.map((u) => [u.before.x, u.after.x])).toEqual([[0, 10], [5, 15]])
    expect(win.endUndoBatch).toHaveBeenCalledWith(expect.anything(), 'nudge')
    expect(win.multiSelection.updateControls).toHaveBeenCalled()
  })

  it('does not double-move children of a selected frame', () => {
    const frame = shape('frame', { shapeName: 'frame' })
    const child = shape('child', { parentFrame: frame })
    nudgeSelection(0, 1, fakeWindow({ selected: [frame, child] }))
    expect(frame.move).toHaveBeenCalledTimes(1)
    expect(child.move).not.toHaveBeenCalled()
  })

  it('finalizes freehand moves and refreshes arrows', () => {
    const stroke = shape('s', { finalizeMove: vi.fn(), updateAttachedArrows: vi.fn() })
    nudgeSelection(1, 1, fakeWindow({ current: stroke }))
    expect(stroke.finalizeMove).toHaveBeenCalled()
    expect(stroke.updateAttachedArrows).toHaveBeenCalled()
  })

  it('is a no-op without a selection', () => {
    expect(nudgeSelection(1, 0, fakeWindow())).toBe(0)
  })
})

describe('layer order shortcuts', () => {
  it('maps Ctrl+[ / ] with and without Shift', () => {
    expect(layerActionForShortcut({ ctrlKey: true, code: 'BracketRight', key: ']' })).toBe('bringForward')
    expect(layerActionForShortcut({ ctrlKey: true, shiftKey: true, code: 'BracketRight', key: '}' })).toBe('bringToFront')
    expect(layerActionForShortcut({ metaKey: true, code: 'BracketLeft', key: '[' })).toBe('sendBackward')
    expect(layerActionForShortcut({ ctrlKey: true, shiftKey: true, key: '{' })).toBe('sendToBack')
    expect(layerActionForShortcut({ key: ']' })).toBeNull()
    expect(layerActionForShortcut({ ctrlKey: true, altKey: true, key: ']' })).toBeNull()
  })

  it('keeps relative order when bringing several shapes to the front', () => {
    const a = shape('a')
    const b = shape('b')
    const c = shape('c')
    const shapes = [a, b, c]
    const calls = []
    const win = fakeWindow({ selected: [b, a], shapes })
    win.__layerOrder = {
      bringToFront: (s) => { calls.push(s.shapeID); shapes.splice(shapes.indexOf(s), 1); shapes.push(s) },
    }
    expect(applyLayerAction('bringToFront', win)).toBe(2)
    expect(calls).toEqual(['a', 'b'])
    expect(shapes.map((s) => s.shapeID)).toEqual(['c', 'a', 'b'])
  })

  it('processes the top-most shape first when moving forward one step', () => {
    const [a, b, c] = [shape('a'), shape('b'), shape('c')]
    const calls = []
    const win = fakeWindow({ selected: [a, b], shapes: [a, b, c] })
    win.__layerOrder = { bringForward: (s) => calls.push(s.shapeID) }
    applyLayerAction('bringForward', win)
    expect(calls).toEqual(['b', 'a'])
  })

  it('ignores unknown actions', () => {
    expect(applyLayerAction('explode', fakeWindow({ current: shape('a') }))).toBe(0)
  })
})

describe('copy / paste styles', () => {
  it('extracts the visual options and label color', () => {
    const s = shape('a', { labelColor: '#e03131', options: { stroke: '#2f9e44', strokeWidth: 4, fill: '#ffc9c9', fillStyle: 'solid', label: 'ignored' } })
    expect(extractStyle(s)).toEqual({ stroke: '#2f9e44', strokeWidth: 4, fill: '#ffc9c9', fillStyle: 'solid', labelColor: '#e03131', opacity: 1, edges: 'sharp' })
    expect(extractStyle(null)).toBeNull()
  })

  it('applies styles as an undoable options change and redraws', () => {
    const target = shape('t')
    const win = fakeWindow()
    expect(applyStyleToShape(target, { stroke: '#1971c2', fillStyle: 'hachure' }, win)).toBe(true)
    expect(target.options).toMatchObject({ stroke: '#1971c2', fillStyle: 'hachure', strokeWidth: 2 })
    expect(win.undo[0]).toMatchObject({ type: 'options', before: { stroke: '#1e1e1e' }, after: { stroke: '#1971c2' } })
    expect(target.draw).toHaveBeenCalled()
  })

  it('does nothing when the style already matches', () => {
    const target = shape('t')
    expect(applyStyleToShape(target, { stroke: '#1e1e1e' }, fakeWindow())).toBe(false)
    expect(target.draw).not.toHaveBeenCalled()
  })

  it('colors text shapes from the copied stroke', () => {
    const attrs = { fill: '#1e1e1e' }
    const textEl = { getAttribute: (k) => attrs[k], setAttribute: (k, v) => { attrs[k] = v } }
    const text = { shapeName: 'text', isSelected: true, group: { querySelector: () => textEl } }
    expect(applyStyleToShape(text, { stroke: '#e03131' }, fakeWindow())).toBe(true)
    expect(attrs.fill).toBe('#e03131')
  })

  it('records text and label color changes for undo (#452)', () => {
    const attrs = { fill: '#1e1e1e' }
    const textEl = { getAttribute: (k) => attrs[k], setAttribute: (k, v) => { attrs[k] = v } }
    const group = { querySelector: () => textEl }
    const win = fakeWindow()
    applyStyleToShape({ shapeName: 'text', group }, { stroke: '#e03131' }, win)
    expect(win.undo).toEqual([{
      type: 'options',
      s: { type: 'text', element: group, shapeName: 'text' },
      before: { color: '#1e1e1e' },
      after: { color: '#e03131' },
    }])

    const labelled = shape('l', { labelColor: '#1e1e1e' })
    const labelWin = fakeWindow()
    applyStyleToShape(labelled, { labelColor: '#e03131' }, labelWin)
    expect(labelWin.undo).toEqual([{
      type: 'label', s: labelled, before: { labelColor: '#1e1e1e' }, after: { labelColor: '#e03131' },
    }])
  })

  it('copies from the first selected shape and pastes onto the selection', () => {
    const source = shape('src', { options: { stroke: '#9c36b5', strokeWidth: 1 } })
    expect(pasteStyles(fakeWindow({ current: source }))).toBe(0)
    expect(copyStyles(fakeWindow({ current: source }))).toBe(true)
    const a = shape('a')
    const b = shape('b')
    const win = fakeWindow({ selected: [a, b] })
    expect(pasteStyles(win)).toBe(2)
    expect(a.options.stroke).toBe('#9c36b5')
    expect(b.options.strokeWidth).toBe(1)
    expect(win.endUndoBatch).toHaveBeenCalledWith(expect.anything(), 'paste-styles')
  })
})

describe('Enter edits the selected label', () => {
  it('opens the embedded label editor', () => {
    const s = shape('a', { startLabelEdit: vi.fn() })
    expect(editSelectedLabel(fakeWindow({ current: s }))).toBe(true)
    expect(s.startLabelEdit).toHaveBeenCalled()
  })

  it('enters text edit mode for text shapes', () => {
    const group = {}
    const win = fakeWindow({ current: { shapeName: 'text', isSelected: true, group } })
    win.__enterTextEditMode = vi.fn()
    expect(editSelectedLabel(win)).toBe(true)
    expect(win.__enterTextEditMode).toHaveBeenCalledWith(group)
  })

  it('ignores multi-selections', () => {
    expect(editSelectedLabel(fakeWindow({ selected: [shape('a'), shape('b')] }))).toBe(false)
  })
})

describe('opacity / edges from the properties panel', () => {
  it('sets opacity on every selected shape as one batch and remembers it for new shapes', () => {
    const a = shape('a', { opacity: 1 })
    const b = shape('b', { shapeName: 'line', opacity: 1 })
    const win = fakeWindow({ selected: [a, b] })
    expect(setSelectionAppearance({ opacity: 40 }, win)).toBe(2)
    expect([a.opacity, b.opacity]).toEqual([0.4, 0.4])
    expect(win.undo.map(u => [u.type, u.before.opacity, u.after.opacity])).toEqual([['appearance', 1, 0.4], ['appearance', 1, 0.4]])
    expect(win.endUndoBatch).toHaveBeenCalledWith(expect.anything(), 'appearance')
    expect(getNextShapeOpacity()).toBe(0.4)
    setNextShapeOpacity(1)
  })

  it('applies edges only to shapes that can round, and redraws them', () => {
    const rect = shape('r', { edges: 'sharp', opacity: 1, updateAttachedArrows: vi.fn() })
    const circle = shape('c', { shapeName: 'circle', opacity: 1 })
    const win = fakeWindow({ selected: [rect, circle] })
    expect(setSelectionAppearance({ edges: 'round' }, win)).toBe(1)
    expect(rect.edges).toBe('round')
    expect(rect.draw).toHaveBeenCalled()
    expect(rect.updateAttachedArrows).toHaveBeenCalled()
    expect(circle.edges).toBeUndefined()
  })

  it('records no undo when nothing changes', () => {
    const rect = shape('r', { edges: 'round', opacity: 0.5 })
    const win = fakeWindow({ current: rect })
    expect(setSelectionAppearance({ opacity: 0.5, edges: 'round' }, win)).toBe(0)
    expect(win.undo).toEqual([])
    setNextShapeOpacity(1)
  })

  it('copy / paste styles carries opacity and edges', () => {
    const source = shape('src', { opacity: 0.3, edges: 'round' })
    copyStyles(fakeWindow({ current: source }))
    const target = shape('t', { opacity: 1, edges: 'sharp' })
    const win = fakeWindow({ current: target })
    expect(pasteStyles(win)).toBe(1)
    expect(target).toMatchObject({ opacity: 0.3, edges: 'round' })
    expect(win.undo.some(u => u.type === 'appearance')).toBe(true)
  })
})

describe('opacity slider drag', () => {
  it('previews live and commits a single undo step per shape on release', () => {
    const a = shape('a', { opacity: 1 })
    const b = shape('b', { opacity: 0.5 })
    const win = fakeWindow({ selected: [a, b] })
    beginAppearanceEdit(win)
    for (const value of [90, 70, 40]) previewAppearance({ opacity: value }, win)
    expect([a.opacity, b.opacity]).toEqual([0.4, 0.4])
    expect(win.undo).toEqual([])
    expect(commitAppearanceEdit(win)).toBe(2)
    expect(win.undo.map(u => [u.before.opacity, u.after.opacity])).toEqual([[1, 0.4], [0.5, 0.4]])
    expect(commitAppearanceEdit(win)).toBe(0)
    setNextShapeOpacity(1)
  })
})

describe('copy / paste styles on arrows', () => {
  it('carries both arrowheads and records an undo snapshot with them', () => {
    const source = shape('src', { shapeName: 'arrow', startArrowhead: 'dot', endArrowhead: 'triangle', options: { stroke: '#e03131' } })
    copyStyles(fakeWindow({ current: source }))
    const target = shape('t', { shapeName: 'arrow', startArrowhead: 'none', endArrowhead: 'arrow', arrowOutlineStyle: 'solid', options: { stroke: '#000' } })
    const win = fakeWindow({ current: target })
    expect(pasteStyles(win)).toBe(1)
    expect([target.startArrowhead, target.endArrowhead]).toEqual(['dot', 'triangle'])
    const change = win.undo.find(u => u.type === 'options')
    expect(change.before).toMatchObject({ startArrowhead: 'none', endArrowhead: 'arrow', stroke: '#000' })
    expect(change.after).toMatchObject({ startArrowhead: 'dot', endArrowhead: 'triangle', stroke: '#e03131' })
  })

  it('does not put arrowheads on non-arrow shapes', () => {
    const source = shape('src', { shapeName: 'arrow', startArrowhead: 'dot', endArrowhead: 'triangle' })
    copyStyles(fakeWindow({ current: source }))
    const rect = shape('r')
    pasteStyles(fakeWindow({ current: rect }))
    expect(rect).not.toHaveProperty('startArrowhead')
  })
})

describe('copy / paste styles onto lines', () => {
  it('carries arrowheads between arrows and lines with an undoable snapshot', () => {
    const source = shape('src', { shapeName: 'arrow', startArrowhead: 'dot', endArrowhead: 'arrow', options: {} })
    copyStyles(fakeWindow({ current: source }))
    const line = shape('ln', { shapeName: 'line', startArrowhead: 'none', endArrowhead: 'none', options: {} })
    const win = fakeWindow({ current: line })
    expect(pasteStyles(win)).toBe(1)
    expect([line.startArrowhead, line.endArrowhead]).toEqual(['dot', 'arrow'])
    const change = win.undo.find(u => u.type === 'options')
    expect(change.before).toMatchObject({ startArrowhead: 'none', endArrowhead: 'none' })
  })
})

describe('align selection', () => {
  it('ignores unknown modes or selections with fewer than 2 shapes', () => {
    const a = shape('a', { x: 10, y: 20, width: 40, height: 20 })
    const b = shape('b', { x: 80, y: 50, width: 60, height: 30 })
    expect(alignSelection('diagonal', fakeWindow({ selected: [a, b] }))).toBe(0)
    expect(alignSelection('left', fakeWindow({ current: a }))).toBe(0)
    expect(alignSelection('left', fakeWindow())).toBe(0)
  })

  it('aligns left, center, and right edges in a single undo batch without moving already-aligned shapes', () => {
    const a = shape('a', { x: 10, y: 0, width: 40, height: 20, finalizeMove: vi.fn(), updateAttachedArrows: vi.fn() })
    const b = shape('b', { x: 70, y: 30, width: 60, height: 40 })
    const win = fakeWindow({ selected: [a, b] })

    // Left: minX = 10 -> only b moves (-60)
    expect(alignSelection('left', win)).toBe(1)
    expect([a.x, b.x]).toEqual([10, 10])
    expect(win.undo).toHaveLength(1)
    expect(win.endUndoBatch).toHaveBeenCalledWith(expect.anything(), 'align-left')
    expect(win.multiSelection.updateControls).toHaveBeenCalled()

    // Center: a=[10..50], b=[10..70] -> collective [10..70], centerX=40 -> a moves +10, b stays
    expect(alignSelection('center', win)).toBe(1)
    expect(a.x).toBe(20)
    expect(b.x).toBe(10)

    // Right: a=[20..60], b=[10..70] -> maxX=70 -> a moves +10
    expect(alignSelection('right', win)).toBe(1)
    expect(a.x).toBe(30)
    expect(a.finalizeMove).toHaveBeenCalled()
    expect(a.updateAttachedArrows).toHaveBeenCalled()
  })

  it('aligns top, middle, and bottom across rectangles, circles, and lines', () => {
    const rect = shape('r', { x: 0, y: 10, width: 20, height: 20 })
    const circle = shape('c', { shapeName: 'circle', x: 50, y: 100, rx: 10, ry: 20 }) // bounds y: [80..120]
    const line = {
      shapeID: 'l',
      shapeName: 'line',
      isSelected: true,
      startPoint: { x: 90, y: 40 },
      endPoint: { x: 110, y: 60 },
      move: vi.fn(function move(dx, dy) {
        this.startPoint.x += dx
        this.startPoint.y += dy
        this.endPoint.x += dx
        this.endPoint.y += dy
      }),
    }
    const win = fakeWindow({ selected: [rect, circle, line] })

    expect(alignSelection('top', win)).toBe(2)
    expect(rect.y).toBe(10)
    expect(circle.y).toBe(30) // top=10 -> center y=30
    expect(line.startPoint.y).toBe(10)

    // Middle: rect [10..30], circle [10..50], line [10..30] -> middleY = 30
    expect(alignSelection('middle', win)).toBe(2)
    expect(rect.y).toBe(20)
    expect(line.startPoint.y).toBe(20)

    // Bottom: maxY = 50 -> rect moves to y=30, line moves to startY=30
    expect(alignSelection('bottom', win)).toBe(2)
    expect(rect.y).toBe(30)
    expect(line.endPoint.y).toBe(50)
  })

  it('skips children of a selected parentFrame and keeps multi-group items intact', () => {
    const frame = shape('frame', { shapeName: 'frame', x: 0, y: 0, width: 100, height: 100 })
    const child = shape('child', { x: 20, y: 20, width: 30, height: 30, parentFrame: frame })
    const g1a = shape('g1a', { x: 50, y: 0, width: 40, height: 20, groupId: 'g1' })
    const g1b = shape('g1b', { x: 60, y: 25, width: 20, height: 10, groupId: 'g1' })

    const win = fakeWindow({ selected: [frame, child, g1a, g1b] })
    // Align left: frame left=0, group g1 left=50 -> g1 moves -50 keeping relative offset between g1a & g1b
    expect(alignSelection('left', win)).toBe(2)
    expect(child.move).not.toHaveBeenCalled()
    expect(g1a.x).toBe(0)
    expect(g1b.x).toBe(10)
  })

  it('aligns individual shapes when every selected shape shares one groupId', () => {
    const a = shape('a', { x: 10, y: 0, width: 20, height: 20, groupId: 'solo' })
    const b = shape('b', { x: 50, y: 30, width: 20, height: 20, groupId: 'solo' })
    expect(alignSelection('left', fakeWindow({ selected: [a, b] }))).toBe(1)
    expect(b.x).toBe(10)
  })
})

describe('distribute selection', () => {
  it('requires at least 3 units and a valid axis', () => {
    const a = shape('a', { x: 0, y: 0, width: 20, height: 20 })
    const b = shape('b', { x: 50, y: 0, width: 20, height: 20 })
    expect(distributeSelection('horizontal', fakeWindow({ selected: [a, b] }))).toBe(0)
    expect(distributeSelection('diagonal', fakeWindow({ selected: [a, b, shape('c', { x: 100, width: 20, height: 20 })] }))).toBe(0)
  })

  it('distributes shapes evenly horizontally regardless of selection order and supports x/y aliases', () => {
    const first = shape('1', { x: 0, y: 0, width: 20, height: 20 })
    const middle = shape('2', { x: 30, y: 0, width: 40, height: 20 })
    const last = shape('3', { x: 120, y: 0, width: 20, height: 20 })
    // Total span 0..140 = 140, sumWidths = 20+40+20 = 80 -> gap = 30 -> middle starts at 20+30 = 50
    const win = fakeWindow({ selected: [last, first, middle] })
    expect(distributeSelection('x', win)).toBe(1)
    expect(first.x).toBe(0)
    expect(middle.x).toBe(50)
    expect(last.x).toBe(120)
    expect(win.endUndoBatch).toHaveBeenCalledWith(expect.anything(), 'distribute-horizontal')
  })

  it('distributes shapes evenly vertically and supports groups as single units', () => {
    const top = shape('top', { x: 0, y: 0, width: 30, height: 20 })
    const gA = shape('gA', { x: 0, y: 25, width: 30, height: 20, groupId: 'mid' })
    const gB = shape('gB', { x: 0, y: 45, width: 30, height: 10, groupId: 'mid' }) // group height = 30 (25..55)
    const bottom = shape('bottom', { x: 0, y: 110, width: 30, height: 20 }) // span 0..130=130, sizes=20+30+20=70 -> gap=30 -> mid starts at 50
    const win = fakeWindow({ selected: [top, gA, gB, bottom] })
    expect(distributeSelection('y', win)).toBe(2)
    expect(top.y).toBe(0)
    expect(gA.y).toBe(50)
    expect(gB.y).toBe(70)
    expect(bottom.y).toBe(110)
    expect(win.endUndoBatch).toHaveBeenCalledWith(expect.anything(), 'distribute-vertical')
  })

  it('exposes UI metadata matching every supported mode and axis', () => {
    expect(ALIGN_BUTTONS.map((b) => b.mode)).toEqual(ALIGN_MODES)
    expect(DISTRIBUTE_BUTTONS.map((b) => b.axis)).toEqual(DISTRIBUTE_AXES)
  })
})

describe('flip selection geometry', () => {
  it('ignores invalid axes or empty selections', () => {
    expect(flipSelection('z', fakeWindow({ current: shape('a') }))).toBe(0)
    expect(flipSelection('h', fakeWindow())).toBe(0)
  })

  it('mirrors arrow/line endpoints and curve control points horizontally and vertically with undo', () => {
    const arrow = {
      shapeID: 'arr',
      shapeName: 'arrow',
      isSelected: true,
      startPoint: { x: 10, y: 20 },
      endPoint: { x: 50, y: 60 },
      controlPoint1: { x: 20, y: 10 },
      controlPoint2: { x: 40, y: 70 },
      draw: vi.fn(),
      updateAttachedArrows: vi.fn(),
    }
    const win = fakeWindow({ current: arrow })
    // center = (30, 40) -> horizontal flip swaps x across 30
    expect(flipSelection('h', win)).toBe(1)
    expect(arrow.startPoint).toEqual({ x: 50, y: 20 })
    expect(arrow.endPoint).toEqual({ x: 10, y: 60 })
    expect(arrow.controlPoint1).toEqual({ x: 40, y: 10 })
    expect(arrow.controlPoint2).toEqual({ x: 20, y: 70 })
    expect(arrow.draw).toHaveBeenCalledTimes(1)
    expect(win.undo[0]).toMatchObject({
      type: 'transform',
      before: { startPoint: { x: 10, y: 20 }, endPoint: { x: 50, y: 60 } },
      after: { startPoint: { x: 50, y: 20 }, endPoint: { x: 10, y: 60 } },
    })
    expect(win.endUndoBatch).toHaveBeenCalledWith(expect.anything(), 'flip-h')

    expect(flipSelection('vertical', win)).toBe(1)
    expect(arrow.startPoint).toEqual({ x: 50, y: 60 })
    expect(arrow.endPoint).toEqual({ x: 10, y: 20 })
  })

  it('mirrors freehand points and calls updateBoundingBox and draw', () => {
    const stroke = {
      shapeID: 'fh',
      shapeName: 'freehandStroke',
      isSelected: true,
      points: [[0, 0, 0.5], [10, 30, 0.7], [40, 10, 0.4]],
      finalizeMove: vi.fn(),
      updateBoundingBox: vi.fn(),
      draw: vi.fn(),
    }
    const win = fakeWindow({ current: stroke })
    // bounds x: [0..40], y: [0..30] -> center=(20, 15)
    expect(flipSelection('horizontal', win)).toBe(1)
    expect(stroke.points).toEqual([[40, 0, 0.5], [30, 30, 0.7], [0, 10, 0.4]])
    expect(stroke.updateBoundingBox).toHaveBeenCalled()
    expect(stroke.draw).toHaveBeenCalled()
  })

  it('mirrors multi-selected boxes around collective center and negates rotation without mirroring labels', () => {
    const left = shape('l', { x: 0, y: 0, width: 20, height: 20, rotation: 15 })
    const right = shape('r', { x: 80, y: 40, width: 20, height: 20, rotation: -30 })
    const win = fakeWindow({ selected: [left, right] })
    // collective x: [0..100] centerX=50; left cx=10->90 (x=80), right cx=90->10 (x=0)
    expect(flipSelection('h', win)).toBe(2)
    expect([left.x, right.x]).toEqual([80, 0])
    expect([left.rotation, right.rotation]).toEqual([-15, 30])
    expect(win.multiSelection.updateControls).toHaveBeenCalled()
  })

  it('flips frames and contained shapes together without double-flipping selected children', () => {
    const child = shape('ch', { x: 10, y: 10, width: 20, height: 20 })
    const frame = shape('fr', {
      shapeName: 'frame',
      x: 0,
      y: 0,
      width: 100,
      height: 80,
      containedShapes: [child],
      updateClipPath: vi.fn(),
    })
    child.parentFrame = frame
    const win = fakeWindow({ selected: [frame, child] })
    // center=(50, 40); child cx=20->80 (x=70)
    expect(flipSelection('h', win)).toBe(1)
    expect(frame.x).toBe(0)
    expect(child.x).toBe(70)
    expect(frame.updateClipPath).toHaveBeenCalled()
  })

  it('keeps bound arrows connected and swaps attachment sides across all target orderings', () => {
    const calcPoint = (att) => {
      const s = att.shape
      if (att.side === 'right') return { x: s.x + s.width, y: s.y + (att.offset?.y ?? s.height / 2) }
      if (att.side === 'left') return { x: s.x, y: s.y + (att.offset?.y ?? s.height / 2) }
      if (att.side === 'top') return { x: s.x + (att.offset?.x ?? s.width / 2), y: s.y }
      if (att.side === 'bottom') return { x: s.x + (att.offset?.x ?? s.width / 2), y: s.y + s.height }
      return { x: s.x, y: s.y }
    }

    for (const order of ['arrow-first', 'arrow-middle', 'arrow-last']) {
      const leftBox = shape('leftBox', { x: 0, y: 10, width: 40, height: 20 })
      const rightBox = shape('rightBox', { x: 100, y: 10, width: 40, height: 20 })
      const arrow = {
        shapeID: 'boundArr',
        shapeName: 'arrow',
        isSelected: true,
        startPoint: { x: 40, y: 20 },
        endPoint: { x: 100, y: 20 },
        attachedToStart: { shape: leftBox, side: 'right', offset: { x: 40, y: 10 } },
        attachedToEnd: { shape: rightBox, side: 'left', offset: { x: 0, y: 10 } },
        calculateAttachedPoint: calcPoint,
        updateAttachments() {
          this.startPoint = calcPoint(this.attachedToStart)
          this.endPoint = calcPoint(this.attachedToEnd)
        },
        getAttachmentState() {
          return {
            attachedToStart: { shapeId: this.attachedToStart.shape.shapeID, side: this.attachedToStart.side, offset: { ...this.attachedToStart.offset } },
            attachedToEnd: { shapeId: this.attachedToEnd.shape.shapeID, side: this.attachedToEnd.side, offset: { ...this.attachedToEnd.offset } },
          }
        },
        draw: vi.fn(),
      }
      for (const box of [leftBox, rightBox]) {
        box.updateAttachedArrows = () => arrow.updateAttachments()
        const origMove = box.move
        box.move = function moveWithArrows(dx, dy) {
          origMove.call(this, dx, dy)
          box.updateAttachedArrows()
        }
      }

      const selected = order === 'arrow-first'
        ? [arrow, leftBox, rightBox]
        : order === 'arrow-middle'
          ? [leftBox, arrow, rightBox]
          : [leftBox, rightBox, arrow]

      const win = fakeWindow({ selected })
      expect(flipSelection('h', win)).toBe(3)
      expect(leftBox.x).toBe(100)
      expect(rightBox.x).toBe(0)
      expect(arrow.attachedToStart.side).toBe('left')
      expect(arrow.attachedToEnd.side).toBe('right')
      expect(arrow.startPoint).toEqual({ x: 100, y: 20 })
      expect(arrow.endPoint).toEqual({ x: 40, y: 20 })
      const arrowUndo = win.undo.find((u) => u.s === arrow)
      expect(arrowUndo.before.attachments.attachedToStart.side).toBe('right')
      expect(arrowUndo.after.attachments.attachedToStart.side).toBe('left')

      arrow.attachedToStart = { shape: leftBox, side: 'top', offset: { x: 10, y: 0 } }
      arrow.attachedToEnd = { shape: rightBox, side: 'bottom', offset: { x: 30, y: 20 } }
      arrow.updateAttachments()
      expect(flipSelection('v', win)).toBe(3)
      expect(arrow.attachedToStart.side).toBe('bottom')
      expect(arrow.attachedToEnd.side).toBe('top')
      expect(arrow.startPoint).toEqual({ x: 110, y: 30 })
      expect(arrow.endPoint).toEqual({ x: 30, y: 10 })
    }
  })
})
