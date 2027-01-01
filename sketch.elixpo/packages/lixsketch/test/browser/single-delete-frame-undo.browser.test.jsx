import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { userEvent } from '@vitest/browser/context'
import rough from 'roughjs'

import ContextMenu from '@/components/canvas/ContextMenu.jsx'
import useKeyboardShortcuts from '@/hooks/useKeyboardShortcuts.js'
import useSketchStore, { TOOLS } from '@/store/useSketchStore.js'
import useUIStore from '@/store/useUIStore.js'

let canvas
let history
let Frame
let Rectangle
let selectionMod

function AppHarness() {
  useKeyboardShortcuts()
  return (
    <div style={{ position: 'relative', zIndex: 10 }}>
      <ContextMenu />
    </div>
  )
}

beforeEach(async () => {
  canvas = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  canvas.id = 'freehand-canvas'
  canvas.setAttribute('viewBox', '0 0 1000 600')
  canvas.style.cssText = 'width:1000px;height:600px;position:absolute;left:0;top:0;z-index:0'
  document.body.appendChild(canvas)

  vi.stubGlobal('svg', canvas)
  vi.stubGlobal('shapes', [])
  vi.stubGlobal('currentShape', null)
  vi.stubGlobal('currentZoom', 1)
  vi.stubGlobal('currentViewBox', canvas.viewBox.baseVal)
  vi.stubGlobal('rough', rough)
  vi.stubGlobal('isSelectionToolActive', true)
  vi.stubGlobal('disableAllSideBars', () => {})
  vi.stubGlobal('squareSideBar', document.createElement('div'))
  vi.stubGlobal('frameSideBar', document.createElement('div'))

  useSketchStore.setState({
    activeTool: TOOLS.SELECT,
    viewMode: false,
    zenMode: false,
  })
  useUIStore.setState({
    activeModal: null,
  })

  history = await import('../../src/core/UndoRedo.js')
  history.setTextReferences(null, null, canvas)
  history.clearUndoHistory()
  vi.stubGlobal('pushDeleteAction', history.pushDeleteAction)
  vi.stubGlobal('undo', history.undo)
  vi.stubGlobal('redo', history.redo)

  const arrowTool = await import('../../src/tools/arrowTool.js')
  vi.stubGlobal('cleanupAttachments', arrowTool.cleanupAttachments)
  const { Arrow } = await import('../../src/shapes/Arrow.js')
  vi.stubGlobal('Arrow', Arrow)

  selectionMod = await import('../../src/core/Selection.js')
  ;({ Frame } = await import('../../src/shapes/Frame.js'))
  ;({ Rectangle } = await import('../../src/shapes/Rectangle.js'))
})

afterEach(() => {
  cleanup()
  history?.clearUndoHistory()
  selectionMod?.multiSelection?.clearSelection()
  canvas?.remove()
  vi.unstubAllGlobals()
})

describe('app single-shape frame deletion in real Chromium (issue #511)', () => {
  it.each(['Delete', 'Backspace'])('releases frame children, cleans clipGroup/clipPath, and restores on undo/redo via %s', async (key) => {
    render(<AppHarness />)

    const frame = new Frame(40, 40, 320, 240, { frameName: 'Boxed' })
    const rect = new Rectangle(80, 80, 120, 90)
    window.shapes.push(frame, rect)
    frame.addShapeToFrame(rect)

    window.selectShape(frame)
    expect(window.currentShape).toBe(frame)
    expect(window.multiSelection.selectedShapes.size).toBe(0)

    await userEvent.keyboard(`{${key}}`)

    expect(window.shapes).toEqual([rect])
    expect(frame.containedShapes).toEqual([])
    expect(rect.parentFrame).toBeNull()
    expect(rect.group.parentNode).toBe(canvas)
    expect(frame.group.parentNode).toBeNull()
    expect(frame.clipGroup.parentNode).toBeNull()
    expect(frame.clipPath.parentNode).toBeNull()

    history.undo()
    expect(window.shapes).toEqual([frame, rect])
    expect(frame.containedShapes).toEqual([rect])
    expect(rect.parentFrame).toBe(frame)
    expect(rect.group.parentNode).toBe(frame.clipGroup)
    expect(frame.group.parentNode).toBe(canvas)
    expect(frame.clipGroup.parentNode).toBe(canvas)
    expect(canvas.contains(frame.clipPath)).toBe(true)

    history.redo()
    expect(window.shapes).toEqual([rect])
    expect(rect.parentFrame).toBeNull()
    expect(rect.group.parentNode).toBe(canvas)
    expect(frame.clipGroup.parentNode).toBeNull()
    expect(frame.clipPath.parentNode).toBeNull()
  })

  it('deletes a regular Frame and its child via app ContextMenu Delete click and restores via undo/redo', async () => {
    const view = render(<AppHarness />)

    const frame = new Frame(40, 40, 320, 240, { frameName: 'MenuFrame' })
    const rect = new Rectangle(90, 90, 100, 80)
    window.shapes.push(frame, rect)
    frame.addShapeToFrame(rect)
    window.selectShape(frame)

    frame.group.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 60,
      clientY: 60,
    }))

    const deleteButton = view.getByRole('button', { name: /^Delete/i })
    await expect.element(deleteButton).toBeVisible()
    await deleteButton.click()

    expect(window.shapes).toEqual([rect])
    expect(frame.containedShapes).toEqual([])
    expect(rect.parentFrame).toBeNull()
    expect(rect.group.parentNode).toBe(canvas)
    expect(frame.clipGroup.parentNode).toBeNull()
    expect(frame.clipPath.parentNode).toBeNull()

    history.undo()
    expect(frame.containedShapes).toEqual([rect])
    expect(rect.parentFrame).toBe(frame)
    expect(rect.group.parentNode).toBe(frame.clipGroup)

    history.redo()
    expect(rect.parentFrame).toBeNull()
    expect(frame.clipGroup.parentNode).toBeNull()
  })

  it('restores a deleted child Rectangle to its Frame at original frameIndex and DOM position', async () => {
    render(<AppHarness />)

    const frame = new Frame(20, 20, 450, 320)
    const first = new Rectangle(40, 50, 80, 60)
    const middle = new Rectangle(150, 50, 80, 60)
    const last = new Rectangle(260, 50, 80, 60)
    window.shapes.push(frame, first, middle, last)
    frame.addShapeToFrame(first)
    frame.addShapeToFrame(middle)
    frame.addShapeToFrame(last)

    window.selectShape(middle)
    await userEvent.keyboard('{Delete}')

    expect(frame.containedShapes).toEqual([first, last])
    expect(middle.parentFrame).toBeNull()
    expect(Array.from(frame.clipGroup.children)).toEqual([first.group, last.group])

    history.undo()
    expect(frame.containedShapes).toEqual([first, middle, last])
    expect(middle.parentFrame).toBe(frame)
    expect(middle.group.parentNode).toBe(frame.clipGroup)
    expect(Array.from(frame.clipGroup.children)).toEqual([first.group, middle.group, last.group])

    history.redo()
    expect(frame.containedShapes).toEqual([first, last])
    expect(middle.parentFrame).toBeNull()
    expect(middle.group.parentNode).toBeNull()
  })

  it('preserves nested Frame group + clipGroup DOM ordering before siblings on undo/redo', async () => {
    render(<AppHarness />)

    const outer = new Frame(10, 10, 500, 400, { frameName: 'Outer' })
    const inner = new Frame(30, 40, 200, 160, { frameName: 'Inner' })
    const deepChild = new Rectangle(50, 70, 90, 60)
    const sibling = new Rectangle(280, 80, 90, 60)
    window.shapes.push(outer, inner, deepChild, sibling)
    inner.addShapeToFrame(deepChild)
    outer.addShapeToFrame(inner)
    outer.addShapeToFrame(sibling)

    window.selectShape(inner)
    await userEvent.keyboard('{Backspace}')

    expect(outer.containedShapes).toEqual([sibling])
    expect(deepChild.parentFrame).toBeNull()
    expect(deepChild.group.parentNode).toBe(canvas)
    expect(inner.clipGroup.parentNode).toBeNull()
    expect(inner.clipPath.parentNode).toBeNull()

    history.undo()
    expect(outer.containedShapes).toEqual([inner, sibling])
    expect(inner.parentFrame).toBe(outer)
    expect(deepChild.parentFrame).toBe(inner)
    expect(deepChild.group.parentNode).toBe(inner.clipGroup)
    expect(Array.from(outer.clipGroup.children)).toEqual([
      inner.group,
      inner.clipGroup,
      sibling.group,
    ])

    history.redo()
    expect(outer.containedShapes).toEqual([sibling])
    expect(deepChild.parentFrame).toBeNull()
    expect(inner.clipGroup.parentNode).toBeNull()
  })

  it('destroys a diagram Frame (_diagramType) and its contained node cleanly via Delete', async () => {
    render(<AppHarness />)

    const diagramFrame = new Frame(20, 20, 300, 220, { frameName: 'Mermaid' })
    diagramFrame._diagramType = 'mermaid'
    const nodeRect = new Rectangle(50, 50, 100, 60)
    window.shapes.push(diagramFrame, nodeRect)
    diagramFrame.addShapeToFrame(nodeRect)

    window.selectShape(diagramFrame)
    await userEvent.keyboard('{Delete}')

    expect(window.shapes).toEqual([])
    expect(diagramFrame.containedShapes).toEqual([])
    expect(diagramFrame.group.parentNode).toBeNull()
    expect(diagramFrame.clipGroup.parentNode).toBeNull()
    expect(diagramFrame.clipPath.parentNode).toBeNull()
    expect(nodeRect.group.parentNode).toBeNull()
  })
})
