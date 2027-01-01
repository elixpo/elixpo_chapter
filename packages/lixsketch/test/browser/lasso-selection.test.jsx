import { afterEach, expect, it, vi } from 'vitest'
import { FreehandStroke } from '../../src/shapes/FreehandStroke.js'

let multiSelection

afterEach(() => {
  multiSelection?.clearSelection()
  window.svg?.remove()
  vi.unstubAllGlobals()
})

it('uses group controls for multiple strokes and lets a single lassoed stroke rotate again', async () => {
  const canvas = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  canvas.setAttribute('viewBox', '0 0 400 400')
  canvas.style.cssText = 'width:400px;height:400px'
  document.body.appendChild(canvas)
  vi.stubGlobal('svg', canvas)
  vi.stubGlobal('currentZoom', 1)
  vi.stubGlobal('currentShape', null)
  vi.stubGlobal('isLassoToolActive', true)
  vi.stubGlobal('disableAllSideBars', () => {})
  vi.stubGlobal('paintBrushSideBar', document.createElement('div'))

  const { handleLassoDown, handleLassoMove, handleLassoUp } = await import('../../src/tools/lassoTool.js')
  multiSelection = window.multiSelection
  const stroke = new FreehandStroke([[100, 200], [200, 200], [300, 200]])
  stroke.rotation = 90
  stroke.draw()
  vi.stubGlobal('shapes', [stroke])

  const { left, top } = canvas.getBoundingClientRect()
  function lasso(x, y, right, bottom) {
    const event = (x, y) => ({ clientX: left + x, clientY: top + y })
    handleLassoDown(event(x, y))
    handleLassoMove(event(right, y))
    handleLassoMove(event(right, bottom))
    handleLassoMove(event(x, bottom))
    handleLassoUp()
  }

  lasso(70, 170, 330, 230)
  expect(window.currentShape).toBeNull()
  expect(stroke.isSelected).toBe(false)

  window.shapes.push(new FreehandStroke([[20, 20], [40, 40]]))
  lasso(5, 5, 395, 395)
  expect(multiSelection.selectedShapes.size).toBe(2)
  expect(canvas.querySelector('.multi-selection-outline')).not.toBeNull()

  lasso(170, 70, 230, 330)
  expect(window.currentShape).toBe(stroke)
  expect(canvas.querySelector('.multi-selection-outline')).toBeNull()
  const outline = stroke.selectionOutline.getBoundingClientRect()
  expect(outline.height).toBeGreaterThan(200)
  expect(outline.width).toBeLessThan(60)
  expect(stroke.anchors).toHaveLength(8)

  const ink = stroke.element.getBoundingClientRect()
  expect(outline.top).toBeLessThan(ink.top)
  expect(outline.bottom).toBeGreaterThan(ink.bottom)
  expect(outline.left).toBeLessThan(ink.left)
  expect(outline.right).toBeGreaterThan(ink.right)

  // Press the circle where Chrome actually paints it, then drag a quarter turn.
  vi.stubGlobal('currentViewBox', canvas.viewBox.baseVal)
  vi.stubGlobal('FreehandStroke', FreehandStroke)
  vi.stubGlobal('isPaintToolActive', false)
  vi.stubGlobal('isSelectionToolActive', true)
  vi.stubGlobal('lastMousePos', null)
  const { handleFreehandMouseDown, handleFreehandMouseMove, handleFreehandMouseUp } =
    await import('../../src/tools/freehandTool.js')
  const circle = stroke.rotationAnchor.getBoundingClientRect()
  handleFreehandMouseDown({
    clientX: circle.left + circle.width / 2,
    clientY: circle.top + circle.height / 2,
  })
  expect(stroke.isSelected).toBe(true)
  const end = { clientX: left + 200, clientY: top + 260 }
  handleFreehandMouseMove(end)
  expect(stroke.rotation).toBeCloseTo(180)
  handleFreehandMouseUp(end)
  expect(stroke.isSelected).toBe(true)

  // At high zoom the resize hit area must not swallow the rotation circle.
  window.currentZoom = 4
  canvas.setAttribute('viewBox', '150 150 100 100')
  stroke.draw()
  const handle = stroke.rotationAnchor.getBoundingClientRect()
  const point = new DOMPoint(handle.left + handle.width / 2, handle.top + handle.height / 2)
    .matrixTransform(canvas.getScreenCTM().inverse())
  expect(stroke.isNearAnchor(point.x, point.y)).toEqual({ type: 'rotate' })
})
