import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

function makeNode(tagName = 'g') {
  const attributes = new Map()
  const children = []
  const node = {
    tagName,
    nodeName: tagName,
    children,
    childNodes: children,
    parentNode: null,
    style: {},
    dataset: {},
    classList: { contains: () => false, add: () => {}, remove: () => {} },
    textContent: '',
    get firstChild() { return children[0] || null },
    get nextSibling() {
      if (!this.parentNode) return null
      const idx = this.parentNode.children.indexOf(this)
      return idx >= 0 ? this.parentNode.children[idx + 1] || null : null
    },
    setAttribute(name, value) { attributes.set(name, String(value)) },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null },
    hasAttribute(name) { return attributes.has(name) },
    removeAttribute(name) { attributes.delete(name) },
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = node
      children.push(child)
      return child
    },
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = node
      const idx = ref ? children.indexOf(ref) : -1
      if (idx >= 0) children.splice(idx, 0, child)
      else children.push(child)
      return child
    },
    removeChild(child) {
      const idx = children.indexOf(child)
      if (idx >= 0) {
        children.splice(idx, 1)
        child.parentNode = null
      }
      return child
    },
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this)
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) {
      if (sel === 'defs') return children.find(c => c.tagName === 'defs') || null
      if (sel === 'text') return children.find(c => c.tagName === 'text') || null
      return null
    },
    querySelectorAll() { return [] },
    getBBox() { return { x: 0, y: 0, width: 80, height: 20 } },
    getComputedTextLength() { return (node.textContent || '').length * 8 },
  }
  return node
}

function installRealCanvasEnv() {
  const svg = makeNode('svg')
  svg.viewBox = { baseVal: { x: 0, y: 0, width: 900, height: 600 } }
  svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 600 })

  const win = {
    getComputedStyle: () => ({ backgroundColor: '#121212', getPropertyValue: () => '' }),
    shapes: [],
    multiSelection: {
      selectedShapes: new Set(),
      clearSelection() {
        for (const s of this.selectedShapes) s.isSelected = false
        this.selectedShapes.clear()
      },
      addShape(shape) {
        this.selectedShapes.add(shape)
        shape.isSelected = true
      },
      updateControls: vi.fn(),
    },
    deleteSelectedShapes() {
      for (const s of win.multiSelection.selectedShapes) {
        const idx = win.shapes.indexOf(s)
        if (idx >= 0) win.shapes.splice(idx, 1)
        s.group?.remove?.()
      }
      win.multiSelection.clearSelection()
    },
  }

  globalThis.document = {
    createElementNS: (_ns, tag) => makeNode(tag),
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => (id === 'freehand-canvas' ? svg : null),
    querySelectorAll: () => [],
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    body: { classList: { contains: () => true }, appendChild: vi.fn() },
  }
  globalThis.window = win
  globalThis.svg = svg
  globalThis.shapes = win.shapes
  globalThis.currentShape = null
  globalThis.currentZoom = 1
  globalThis.currentViewBox = { x: 0, y: 0, width: 900, height: 600 }
  globalThis.pushCreateAction = vi.fn()
  globalThis.pushDeleteAction = vi.fn()
  globalThis.beginUndoBatch = vi.fn(() => [])
  globalThis.endUndoBatch = vi.fn()
  globalThis.clearUndoHistory = vi.fn()
  globalThis.pushCanvasResetAction = vi.fn()
  globalThis.disableAllSideBars = vi.fn()
  globalThis.lineSideBar = { classList: { add: vi.fn(), remove: vi.fn() } }
  globalThis.squareSideBar = { classList: { add: vi.fn(), remove: vi.fn() } }
  globalThis.circleSideBar = { classList: { add: vi.fn(), remove: vi.fn() } }
  globalThis.rough = {
    svg: () => ({
      rectangle: () => makeNode('path'),
      ellipse: () => makeNode('path'),
      line: () => makeNode('path'),
      path: () => makeNode('path'),
    }),
  }

  return svg
}

function teardownCanvasEnv() {
  for (const key of [
    'document',
    'window',
    'svg',
    'shapes',
    'currentShape',
    'currentZoom',
    'currentViewBox',
    'pushCreateAction',
    'pushDeleteAction',
    'beginUndoBatch',
    'endUndoBatch',
    'clearUndoHistory',
    'pushCanvasResetAction',
    'disableAllSideBars',
    'lineSideBar',
    'squareSideBar',
    'circleSideBar',
    'rough',
  ]) {
    delete globalThis[key]
  }
}

describe('CopyPaste instance options preservation (production shapes)', () => {
  beforeEach(() => {
    installRealCanvasEnv()
  })

  afterEach(() => {
    teardownCanvasEnv()
  })

  it('preserves Line label, labelColor, and labelFontSize on duplicate, copy/paste, cut/paste, and frame duplicate', async () => {
    const { Line } = await import('../../src/shapes/Line.js')
    const { Frame } = await import('../../src/shapes/Frame.js')
    const copyPaste = await import('../../src/core/CopyPaste.js')

    const line = new Line({ x: 40, y: 60 }, { x: 240, y: 120 }, { stroke: '#ffffff', strokeWidth: 2 })
    line.setLabel('HTTP/2', '#ffcc00', 18)
    globalThis.shapes.push(line)
    globalThis.window.multiSelection.addShape(line)

    const [dupLine] = copyPaste.duplicateSelected({ offsetX: 20, offsetY: 20 })
    expect(dupLine.label).toBe('HTTP/2')
    expect(dupLine.labelColor).toBe('#ffcc00')
    expect(dupLine.labelFontSize).toBe(18)

    globalThis.window.multiSelection.clearSelection()
    globalThis.window.multiSelection.addShape(line)
    expect(copyPaste.copySelected()).toBe(true)
    expect(copyPaste.pasteClipboard()).toBe(true)
    const pastedLine = globalThis.shapes.at(-1)
    expect(pastedLine.label).toBe('HTTP/2')
    expect(pastedLine.labelColor).toBe('#ffcc00')
    expect(pastedLine.labelFontSize).toBe(18)

    const frame = new Frame(10, 20, 320, 200, { frameName: 'Network' })
    const framedLine = new Line({ x: 50, y: 80 }, { x: 250, y: 80 }, { stroke: '#00d8ff' })
    framedLine.setLabel('gRPC', '#7ef9ff', 16)
    frame.addShapeToFrame(framedLine)
    globalThis.shapes.push(frame, framedLine)
    globalThis.window.multiSelection.clearSelection()
    globalThis.window.multiSelection.addShape(frame)

    const [dupFrame] = copyPaste.duplicateSelected({ offsetX: 30, offsetY: 30 })
    expect(dupFrame.containedShapes).toHaveLength(1)
    expect(dupFrame.containedShapes[0].label).toBe('gRPC')
    expect(dupFrame.containedShapes[0].labelColor).toBe('#7ef9ff')
    expect(dupFrame.containedShapes[0].labelFontSize).toBe(16)

    globalThis.window.multiSelection.clearSelection()
    globalThis.window.multiSelection.addShape(line)
    expect(copyPaste.cutSelected()).toBe(true)
    expect(copyPaste.pasteClipboard()).toBe(true)
    const cutPastedLine = globalThis.shapes.at(-1)
    expect(cutPastedLine.label).toBe('HTTP/2')
    expect(cutPastedLine.labelColor).toBe('#ffcc00')
    expect(cutPastedLine.labelFontSize).toBe(18)
  })

  it('does not resurrect a cleared Line label on duplicate or shapeOptions serialization', async () => {
    const { Line } = await import('../../src/shapes/Line.js')
    const { shapeOptions } = await import('../../src/core/SceneSerializer.js')
    const copyPaste = await import('../../src/core/CopyPaste.js')

    const line = new Line(
      { x: 10, y: 10 },
      { x: 150, y: 10 },
      { label: 'Stale', labelColor: '#ff0000', labelFontSize: 22 }
    )
    line.setLabel('')
    globalThis.shapes.push(line)
    globalThis.window.multiSelection.addShape(line)

    const [dupLine] = copyPaste.duplicateSelected({ offsetX: 15, offsetY: 15 })
    expect(dupLine.label).toBe('')
    expect(shapeOptions(line)).not.toHaveProperty('label')
    expect(shapeOptions(line)).not.toHaveProperty('labelColor')
    expect(shapeOptions(line)).not.toHaveProperty('labelFontSize')
  })

  it('preserves Rectangle and Circle instance shading and labelBg on duplicate and copy/paste', async () => {
    const { Rectangle } = await import('../../src/shapes/Rectangle.js')
    const { Circle } = await import('../../src/shapes/Circle.js')
    const copyPaste = await import('../../src/core/CopyPaste.js')

    const rect = new Rectangle(40, 40, 120, 60, { stroke: '#4A90D9' })
    rect.shadeColor = '#4A90D9'
    rect.shadeOpacity = 0.35
    rect.shadeDirection = 'left'
    rect.labelBg = false
    rect.setLabel('Service')
    rect.draw()

    globalThis.shapes.push(rect)
    globalThis.window.multiSelection.addShape(rect)
    const [dupRect] = copyPaste.duplicateSelected({ offsetX: 25, offsetY: 25 })

    expect(dupRect.shadeColor).toBe('#4A90D9')
    expect(dupRect.shadeOpacity).toBe(0.35)
    expect(dupRect.shadeDirection).toBe('left')
    expect(dupRect.labelBg).toBe(false)
    expect(dupRect.label).toBe('Service')

    const circle = new Circle(280, 180, 50, 40, { stroke: '#22c55e' })
    circle.shadeColor = '#22c55e'
    circle.shadeOpacity = 0.3
    circle.shadeDirection = 'top'
    circle.setLabel('Cache')
    circle.draw()

    globalThis.window.multiSelection.clearSelection()
    globalThis.shapes.push(circle)
    globalThis.window.multiSelection.addShape(circle)
    expect(copyPaste.copySelected()).toBe(true)
    expect(copyPaste.pasteClipboard()).toBe(true)
    const pastedCircle = globalThis.shapes.at(-1)

    expect(pastedCircle.shadeColor).toBe('#22c55e')
    expect(pastedCircle.shadeOpacity).toBe(0.3)
    expect(pastedCircle.shadeDirection).toBe('top')
    expect(pastedCircle.label).toBe('Cache')
  })

  it('drops stale initial shading and labelBg when cleared on a Rectangle instance', async () => {
    const { Rectangle } = await import('../../src/shapes/Rectangle.js')
    const { shapeOptions } = await import('../../src/core/SceneSerializer.js')
    const copyPaste = await import('../../src/core/CopyPaste.js')

    const rect = new Rectangle(20, 20, 100, 50, {
      shadeColor: '#4A90D9',
      shadeOpacity: 0.4,
      shadeDirection: 'right',
      labelBg: false,
    })
    rect.shadeColor = null
    rect.labelBg = true
    rect.draw()

    globalThis.shapes.push(rect)
    globalThis.window.multiSelection.addShape(rect)
    const [dupRect] = copyPaste.duplicateSelected({ offsetX: 10, offsetY: 10 })

    expect(dupRect.shadeColor).toBeNull()
    expect(dupRect.labelBg).toBe(true)
    expect(shapeOptions(rect)).not.toHaveProperty('shadeColor')
    expect(shapeOptions(rect)).not.toHaveProperty('labelBg')
  })
})
