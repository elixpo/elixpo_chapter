import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Issue #464: dropping a shape into a frame pushes a move and a frame change.
// Both belong to one gesture, so one undo has to revert both.

let canvas
let history
let Frame

const tools = {
  rectangle: {
    load: () => import('../../src/tools/rectangleTool.js'),
    shapeClass: () => import('../../src/shapes/Rectangle.js'),
    className: 'Rectangle',
    handlers: ['handleMouseDownRect', 'handleMouseMoveRect', 'handleMouseUpRect'],
    flag: 'isSquareToolActive',
  },
  circle: {
    load: () => import('../../src/tools/circleTool.js'),
    shapeClass: () => import('../../src/shapes/Circle.js'),
    className: 'Circle',
    handlers: ['handleMouseDownCircle', 'handleMouseMoveCircle', 'handleMouseUpCircle'],
    flag: 'isCircleToolActive',
  },
  line: {
    load: () => import('../../src/tools/lineTool.js'),
    shapeClass: () => import('../../src/shapes/Line.js'),
    className: 'Line',
    handlers: ['handleMouseDownLine', 'handleMouseMoveLine', 'handleMouseUpLine'],
    flag: 'isLineToolActive',
  },
  arrow: {
    load: () => import('../../src/tools/arrowTool.js'),
    shapeClass: () => import('../../src/shapes/Arrow.js'),
    className: 'Arrow',
    handlers: ['handleMouseDownArrow', 'handleMouseMoveArrow', 'handleMouseUpArrow'],
    flag: 'isArrowToolActive',
  },
  freehand: {
    load: () => import('../../src/tools/freehandTool.js'),
    shapeClass: () => import('../../src/shapes/FreehandStroke.js'),
    className: 'FreehandStroke',
    handlers: ['handleFreehandMouseDown', 'handleFreehandMouseMove', 'handleFreehandMouseUp'],
    flag: 'isPaintToolActive',
  },
}

beforeEach(async () => {
  canvas = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  canvas.setAttribute('viewBox', '0 0 1000 600')
  canvas.style.cssText = 'width:1000px;height:600px;position:absolute;left:0;top:0'
  document.body.appendChild(canvas)
  vi.stubGlobal('svg', canvas)
  vi.stubGlobal('shapes', [])
  vi.stubGlobal('currentShape', null)
  vi.stubGlobal('currentZoom', 1)
  vi.stubGlobal('currentViewBox', canvas.viewBox.baseVal)
  vi.stubGlobal('lastMousePos', null)
  vi.stubGlobal('isSelectionToolActive', false)
  vi.stubGlobal('disableAllSideBars', () => {})
  for (const name of ['squareSideBar', 'circleSideBar', 'lineSideBar', 'arrowSideBar', 'paintBrushSideBar']) {
    vi.stubGlobal(name, document.createElement('div'))
  }
  for (const { flag } of Object.values(tools)) vi.stubGlobal(flag, false)

  const rough = (await import('roughjs')).default
  vi.stubGlobal('rough', rough)
  history = await import('../../src/core/UndoRedo.js')
  history.setTextReferences(null, null, canvas)
  history.clearUndoHistory()
  ;({ Frame } = await import('../../src/shapes/Frame.js'))
  for (const { shapeClass, className } of Object.values(tools)) {
    vi.stubGlobal(className, (await shapeClass())[className])
  }
})

afterEach(() => {
  history.clearUndoHistory()
  canvas.remove()
  vi.unstubAllGlobals()
})

async function setup(name) {
  const tool = tools[name]
  const module = await tool.load()
  const [down, move, up] = tool.handlers.map((handler) => module[handler])
  return {
    gesture([fromX, fromY], [toX, toY]) {
      const { left, top } = canvas.getBoundingClientRect()
      const event = (x, y) => ({
        clientX: left + x, clientY: top + y, button: 0, shiftKey: false, target: canvas,
        preventDefault() {}, stopPropagation() {},
      })
      down(event(fromX, fromY))
      for (let step = 1; step <= 5; step += 1) {
        move(event(fromX + ((toX - fromX) * step) / 5, fromY + ((toY - fromY) * step) / 5))
      }
      up(event(toX, toY))
    },
    use(mode) {
      window[tool.flag] = mode === 'draw'
      window.isSelectionToolActive = mode === 'select'
    },
  }
}

function addFrame(x, y) {
  const frame = new Frame(x, y, 300, 250)
  frame.draw()
  window.shapes.push(frame)
  return frame
}

function state(shape) {
  const point = shape.startPoint
    || (shape.points && { x: shape.points[0][0], y: shape.points[0][1] })
    || shape
  // Frames are reported by index so that a failure stays readable.
  const frames = window.shapes.filter((s) => s.shapeName === 'frame')
  return {
    x: Math.round(point.x),
    y: Math.round(point.y),
    frame: frames.indexOf(shape.parentFrame),
    memberOf: frames.flatMap((frame, index) => (frame.containedShapes.includes(shape) ? [index] : [])),
    clippedBy: frames.findIndex((frame) => frame.clipGroup === shape.group.parentNode),
  }
}

const names = (list) => list.map((shape) => shape.shapeName)

const drags = {
  'into a frame': { start: [100, 100], to: [425, 90], frames: [-1, 0] },
  'out of a frame': { start: [500, 100], to: [125, 120], frames: [0, -1] },
  'between two frames': { start: [500, 100], to: [525, 420], frames: [0, 1] },
  'within one frame': { start: [500, 100], to: [545, 135], frames: [0, 0] },
}

describe.each(Object.keys(tools))('%s and frames', (name) => {
  it.each(Object.entries(drags))('undoes a drag %s in one step', async (_label, { start, to, frames }) => {
    const { gesture, use } = await setup(name)
    addFrame(400, 30)
    addFrame(400, 320)
    use('draw')
    gesture(start, [start[0] + 100, start[1] + 80])
    const shape = window.shapes.at(-1)
    use('select')
    const before = state(shape)
    expect(before.frame).toBe(frames[0])

    // A quarter of the way along, clear of the bend handle in the middle.
    gesture([start[0] + 25, start[1] + 20], to)
    const after = state(shape)
    expect(after.frame).toBe(frames[1])
    expect([after.x, after.y]).not.toEqual([before.x, before.y])

    history.undo()
    expect(state(shape)).toEqual(before)
    history.redo()
    expect(state(shape)).toEqual(after)
    history.undo()
    expect(state(shape)).toEqual(before)
  })

  it('undoes drawing inside a frame in one step', async () => {
    const { gesture, use } = await setup(name)
    const frame = addFrame(400, 30)
    use('draw')
    gesture([500, 100], [600, 180])
    const shape = window.shapes.at(-1)
    const drawn = state(shape)
    expect(drawn.frame).toBe(0)

    // A second shape shows the next undo reaches it, not a leftover step.
    gesture([420, 60], [480, 90])
    const second = window.shapes.at(-1)
    history.undo()
    expect(names(window.shapes)).toEqual(['frame', shape.shapeName])
    expect(names(frame.containedShapes)).toEqual([shape.shapeName])
    expect(state(shape)).toEqual(drawn)
    expect(second.group.isConnected).toBe(false)

    history.undo()
    expect(names(window.shapes)).toEqual(['frame'])
    expect(names(frame.containedShapes)).toEqual([])
    expect(shape.group.isConnected).toBe(false)

    history.redo()
    expect(state(shape)).toEqual(drawn)
  })
})
