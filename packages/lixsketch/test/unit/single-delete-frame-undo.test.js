import path from 'node:path'
import vm from 'node:vm'
import { build } from 'esbuild'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const repoRoot = path.resolve(import.meta.dirname, '../../../..')

// Minimal SVG DOM double preserving sibling order and parent/clipGroup semantics.
function createNode(tagName, name = tagName) {
  const attrs = new Map()
  return {
    tagName,
    name,
    children: [],
    parentNode: null,
    style: {},
    textContent: '',
    classList: { add() {}, remove() {}, contains: () => false },
    attributes: attrs,
    get firstChild() { return this.children[0] || null },
    get nextSibling() {
      const siblings = this.parentNode?.children
      return siblings?.[siblings.indexOf(this) + 1] || null
    },
    setAttribute(k, v) { attrs.set(k, String(v)) },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null },
    hasAttribute(k) { return attrs.has(k) },
    removeAttribute(k) { attrs.delete(k) },
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) {
      if (sel === 'defs') return this.children.find((c) => c.tagName === 'defs') || null
      return null
    },
    querySelectorAll() { return [] },
    appendChild(child) { return this.insertBefore(child, null) },
    removeChild(child) {
      const index = this.children.indexOf(child)
      if (index === -1) throw new Error(`removeChild: ${child.name} is not a child of ${this.name}`)
      this.children.splice(index, 1)
      child.parentNode = null
      return child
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
    remove() { this.parentNode?.removeChild(this) },
    contains(target) {
      if (target === this) return true
      return this.children.some((c) => c.contains(target))
    },
    getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 } },
  }
}

const listeners = new Map()
const svgNode = createNode('svg', 'svg-root')
const defsNode = createNode('defs', 'defs')
svgNode.appendChild(defsNode)

const generator = {
  path: () => createNode('path', 'rough-path'),
  linearPath: () => createNode('path', 'rough-linear'),
  polygon: () => createNode('path', 'rough-polygon'),
  circle: () => createNode('circle', 'rough-circle'),
}

globalThis.document = {
  addEventListener(type, fn) {
    if (!listeners.has(type)) listeners.set(type, [])
    listeners.get(type).push(fn)
  },
  removeEventListener(type, fn) {
    const arr = listeners.get(type) || []
    const index = arr.indexOf(fn)
    if (index !== -1) arr.splice(index, 1)
  },
  getElementById(id) { return id === 'freehand-canvas' ? svgNode : null },
  querySelector() { return null },
  querySelectorAll() { return [] },
  activeElement: null,
  body: { classList: { contains: () => true }, style: {} },
  createElementNS(_ns, tag) { return createNode(tag, tag) },
}

globalThis.HTMLElement = function HTMLElement() {}
globalThis.window = globalThis
globalThis.svg = svgNode
globalThis.rough = { svg: () => generator }
globalThis.currentZoom = 1
globalThis.shapes = []
globalThis.currentShape = null
globalThis.disableAllSideBars = vi.fn()
globalThis.innerWidth = 1280
globalThis.innerHeight = 800
globalThis.getComputedStyle = () => ({ backgroundColor: '#ffffff' })
globalThis.addEventListener = () => {}
globalThis.removeEventListener = () => {}

const { Arrow } = await import('../../src/shapes/Arrow.js')
globalThis.Arrow = Arrow
const { Frame } = await import('../../src/shapes/Frame.js')
globalThis.Frame = Frame

const {
  clearUndoHistory,
  pushDeleteAction,
  redo,
  setTextReferences,
  undo,
} = await import('../../src/core/UndoRedo.js')
const { cleanupAttachments } = await import('../../src/tools/arrowTool.js')
const { installEngineShortcuts } = await import('../../src/EngineShortcuts.js')
const { deleteSingleShape } = await import('../../src/core/CanvasCommands.js')

globalThis.pushDeleteAction = pushDeleteAction
globalThis.cleanupAttachments = cleanupAttachments
globalThis.undo = undo
globalThis.redo = redo
globalThis.multiSelection = { selectedShapes: new Set(), clearSelection() { this.selectedShapes.clear() } }
globalThis.selectShape = (shape) => { globalThis.currentShape = shape }
setTextReferences(null, null, svgNode)

function dispatchDocEvent(type, eventObj) {
  for (const fn of [...(listeners.get(type) || [])]) {
    fn(eventObj)
  }
}

function resetScene() {
  clearUndoHistory()
  svgNode.children.forEach((c) => { c.parentNode = null })
  svgNode.children.length = 0
  defsNode.children.forEach((c) => { c.parentNode = null })
  defsNode.children.length = 0
  svgNode.appendChild(defsNode)
  globalThis.shapes.length = 0
  globalThis.currentShape = null
  globalThis.multiSelection.clearSelection()
  globalThis.disableAllSideBars = vi.fn()
  delete globalThis.__requestLinkedShapeDeletion
  listeners.clear()
}

function makeFrame(id, children = [], { diagramType = null, attachable = true } = {}) {
  const group = createNode('g', id)
  const clipGroup = createNode('g', `${id}-clipGroup`)
  const clipPath = createNode('clipPath', `${id}-clipPath`)
  clipPath.setAttribute('id', `clip-${id}`)
  clipGroup.setAttribute('clip-path', `url(#clip-${id})`)
  defsNode.appendChild(clipPath)
  svgNode.appendChild(group)
  svgNode.appendChild(clipGroup)

  const frame = {
    shapeID: id,
    shapeName: 'frame',
    x: 0,
    y: 0,
    width: 300,
    height: 200,
    rotation: 0,
    options: {},
    group,
    clipGroup,
    clipPath,
    containedShapes: [],
    parentFrame: null,
    isSelected: true,
    _diagramType: diagramType,
    destroyCalls: 0,
    getAttachedArrowPoint: attachable ? () => ({ x: 150, y: 100 }) : undefined,
    draw() {},
    addShapeToFrame(child) {
      if (!child || this.containedShapes.includes(child)) return
      if (child.parentFrame && child.parentFrame !== this) {
        child.parentFrame.removeShapeFromFrame(child)
      }
      this.containedShapes.push(child)
      child.parentFrame = this
      const el = child.group || child.element
      if (el && el.parentNode !== this.clipGroup) {
        el.parentNode?.removeChild(el)
        this.clipGroup.appendChild(el)
      }
      if (child.shapeName === 'frame' && child.clipGroup && child.clipGroup.parentNode !== this.clipGroup) {
        child.clipGroup.parentNode?.removeChild(child.clipGroup)
        this.clipGroup.appendChild(child.clipGroup)
      }
    },
    removeShapeFromFrame(child) {
      const idx = this.containedShapes.indexOf(child)
      if (idx === -1) return
      this.containedShapes.splice(idx, 1)
      if (child.parentFrame === this) child.parentFrame = null
      const el = child.group || child.element
      if (el && el.parentNode === this.clipGroup) {
        this.clipGroup.removeChild(el)
        svgNode.appendChild(el)
      }
      if (child.shapeName === 'frame' && child.clipGroup && child.clipGroup.parentNode === this.clipGroup) {
        this.clipGroup.removeChild(child.clipGroup)
        svgNode.appendChild(child.clipGroup)
      }
    },
    destroy() {
      this.destroyCalls += 1
      const isDiagram = !!this._diagramType
      for (const child of [...this.containedShapes]) {
        if (isDiagram) {
          cleanupAttachments(child)
          child.group?.parentNode?.removeChild(child.group)
          const ci = globalThis.shapes.indexOf(child)
          if (ci !== -1) globalThis.shapes.splice(ci, 1)
        } else if (child.group) {
          if (child.group.parentNode === this.clipGroup) this.clipGroup.removeChild(child.group)
          svgNode.appendChild(child.group)
        }
        child.parentFrame = null
      }
      this.containedShapes = []
      clipPath.parentNode?.removeChild(clipPath)
      clipGroup.parentNode?.removeChild(clipGroup)
      group.parentNode?.removeChild(group)
      const fi = globalThis.shapes.indexOf(this)
      if (fi !== -1) globalThis.shapes.splice(fi, 1)
    },
  }
  globalThis.shapes.push(frame)
  for (const ch of children) frame.addShapeToFrame(ch)
  return frame
}

function makeRect(id, x = 20) {
  const group = createNode('g', id)
  const rect = {
    shapeID: id,
    shapeName: 'rectangle',
    x,
    y: 20,
    width: 80,
    height: 60,
    rotation: 0,
    options: {},
    group,
    parentFrame: null,
    isSelected: false,
    draw() {},
    getAttachedArrowPoint: () => ({ x: x + 40, y: 50 }),
  }
  svgNode.appendChild(group)
  globalThis.shapes.push(rect)
  return rect
}

async function loadAppKeyboardShortcuts() {
  const result = await build({
    entryPoints: [path.join(repoRoot, 'src/hooks/useKeyboardShortcuts.js')],
    bundle: true,
    write: false,
    format: 'cjs',
    plugins: [{
      name: 'mock-app-shortcut-deps',
      setup(b) {
        b.onResolve({ filter: /^(react|@\/.*)$/ }, (args) => ({
          path: args.path,
          namespace: 'mock-app-shortcut',
        }))
        b.onLoad({ filter: /.*/, namespace: 'mock-app-shortcut' }, (args) => {
          if (args.path === 'react') {
            return { contents: 'module.exports = { useEffect(fn) { return fn(); } };', loader: 'js' }
          }
          if (args.path === '@/store/useSketchStore') {
            return {
              contents: `
                const state = { viewMode: false, activeTool: 'select', previousTool: null, toggleZenMode(){}, setActiveTool(){}, toggleGrid(){}, toggleSnapToObjects(){}, togglePropertiesSidebar(){} };
                const useSketchStore = (sel) => sel(state);
                useSketchStore.getState = () => state;
                module.exports = { __esModule: true, default: useSketchStore, TOOLS: { SELECT:'select',PAN:'pan',RECTANGLE:'rectangle',CIRCLE:'circle',LINE:'line',ARROW:'arrow',FREEHAND:'freehand',TEXT:'text',FRAME:'frame',ERASER:'eraser',LASER:'laser' }, SHORTCUT_MAP: {} };
              `,
              loader: 'js',
            }
          }
          if (args.path === '@/store/useUIStore') {
            return {
              contents: `
                const ui = { activeModal: null, closeModal(){}, toggleHelpModal(){}, openSaveModal(){}, toggleCommandPalette(){}, toggleShortcutsBar(){}, toggleFindBar(){} };
                module.exports = { __esModule: true, default: { getState: () => ui }, hasBlockingModalOpen: () => false, hasBlockingStoreModal: () => false };
              `,
              loader: 'js',
            }
          }
          return { contents: 'module.exports = { __esModule: true, default: {}, showToast(){}, openSceneFilePicker(){}, saveLixSketchFile(){} };', loader: 'js' }
        })
      },
    }],
  })
  const mod = { exports: {} }
  vm.runInThisContext(`(function(module, exports, require) {\n${result.outputFiles[0].text}\n})`)(mod, mod.exports, () => ({}))
  return mod.exports.default
}

let stubCounter = 0

async function loadContextMenuTrigger(relativeEntry) {
  let capturedItems = []
  let hookStates = []
  let stateIdx = 0

  const stubKey = `__CM_REACT_STUB_${++stubCounter}__`
  globalThis[stubKey] = {
    useState(init) {
      const i = stateIdx++
      if (!(i in hookStates)) hookStates[i] = typeof init === 'function' ? init() : init
      return [hookStates[i], (v) => { hookStates[i] = typeof v === 'function' ? v(hookStates[i]) : v }]
    },
    useEffect(fn) { fn() },
    useCallback(fn) { return fn },
    useRef(v) { return { current: v } },
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      if (type && props && props.label) capturedItems.push({ label: props.label, onClick: props.onClick })
      return { type, props, children }
    },
  }

  const result = await build({
    entryPoints: [path.join(repoRoot, relativeEntry)],
    bundle: true,
    write: false,
    format: 'cjs',
    jsx: 'transform',
    jsxFactory: `globalThis.${stubKey}.createElement`,
    jsxFragment: `globalThis.${stubKey}.Fragment`,
    plugins: [{
      name: 'mock-cm-deps',
      setup(b) {
        b.onResolve({
          filter: /^(react|@\/.*|\.\.?\/.*store\/.*|\.\.?\/.*utils\/.*|\.\/AlignDistributeGroup)$/,
        }, (args) => ({
          path: args.path,
          namespace: 'mock-cm-dep',
        }))
        b.onLoad({ filter: /.*/, namespace: 'mock-cm-dep' }, (args) => {
          if (args.path === 'react') {
            return {
              contents: `const r = globalThis.${stubKey}; export default r; export const { useState, useEffect, useCallback, useRef, Fragment, createElement } = r;`,
              loader: 'js',
            }
          }
          if (args.path.endsWith('useSketchStore')) {
            return {
              contents: 'const s={gridEnabled:false,snapToObjects:true,zenMode:false,viewMode:false,canvasBackground:null}; const f=(fn)=>fn(s); f.getState=()=>s; export default f;',
              loader: 'js',
            }
          }
          if (args.path.endsWith('useUIStore')) {
            return {
              contents: 'const s={theme:"dark",toggleFindBar(){}}; const f={getState:()=>s}; export default f;',
              loader: 'js',
            }
          }
          if (args.path.endsWith('canvasBackgrounds')) {
            return {
              contents: 'export const DEFAULT_CANVAS_BACKGROUNDS={dark:"#121212",light:"#ffffff"};',
              loader: 'js',
            }
          }
          return {
            contents: 'export default () => null; export function showToast(){} export function focusDocumentBlock(){} export function getShapeDocBlockIds(){ return []; } export function createExportSVG(){} export function renderExportCanvas(){} export function canvasToLosslessPNG(){}',
            loader: 'js',
          }
        })
      },
    }],
  })

  const mod = { exports: {} }
  vm.runInThisContext(`(function(module, exports, require) {\n${result.outputFiles[0].text}\n})`)(mod, mod.exports, () => ({}))
  const ContextMenu = mod.exports.default

  return function clickDelete(shape) {
    if (!globalThis.shapes.includes(shape)) throw new Error('Shape not in scene')
    shape.isSelected = true
    globalThis.currentShape = shape
    capturedItems = []
    hookStates = []
    stateIdx = 0
    ContextMenu()
    dispatchDocEvent('contextmenu', {
      target: svgNode,
      clientX: 50,
      clientY: 50,
      preventDefault() {},
    })
    capturedItems = []
    stateIdx = 0
    ContextMenu()
    const delItem = capturedItems.find((i) => i.label === 'Delete')
    if (!delItem) throw new Error('Delete menu item not rendered')
    delItem.onClick()
  }
}

const useAppKeyboardShortcuts = await loadAppKeyboardShortcuts()
const clickAppContextMenuDelete = await loadContextMenuTrigger('src/components/canvas/ContextMenu.jsx')
const clickPkgContextMenuDelete = await loadContextMenuTrigger('packages/lixsketch/src/react/components/canvas/ContextMenu.jsx')

let uninstallEngine = null

beforeEach(() => {
  resetScene()
})

afterEach(() => {
  if (uninstallEngine) {
    uninstallEngine()
    uninstallEngine = null
  }
  resetScene()
})

function keyEvent(key) {
  return { key, target: svgNode, preventDefault() {}, stopPropagation() {} }
}

describe('single-shape frame deletion across entrypoints (issue #511)', () => {
  it.each([
    ['app keyboard Delete', () => { useAppKeyboardShortcuts(); dispatchDocEvent('keydown', keyEvent('Delete')) }],
    ['app keyboard Backspace', () => { useAppKeyboardShortcuts(); dispatchDocEvent('keydown', keyEvent('Backspace')) }],
    ['app context menu Delete', (shape) => { clickAppContextMenuDelete(shape) }],
    ['package EngineShortcuts Delete', () => { uninstallEngine = installEngineShortcuts({ setActiveTool() {}, activeTool: 'select' }); dispatchDocEvent('keydown', keyEvent('Delete')) }],
    ['package EngineShortcuts Backspace', () => { uninstallEngine = installEngineShortcuts({ setActiveTool() {}, activeTool: 'select' }); dispatchDocEvent('keydown', keyEvent('Backspace')) }],
    ['package context menu Delete', (shape) => { clickPkgContextMenuDelete(shape) }],
  ])('%s releases children, removes frame DOM elements, and restores cleanly on undo/redo', (_label, triggerDelete) => {
    const child = makeRect('child-1')
    const sibling = makeRect('outside-1', 400)
    const frame = makeFrame('frame-1', [child])
    globalThis.currentShape = frame

    triggerDelete(frame)

    expect(globalThis.shapes).toEqual([child, sibling])
    expect(frame.containedShapes).toEqual([])
    expect(child.parentFrame).toBeNull()
    expect(child.group.parentNode).toBe(svgNode)
    expect(frame.group.parentNode).toBeNull()
    expect(frame.clipGroup.parentNode).toBeNull()
    expect(frame.clipPath.parentNode).toBeNull()
    expect(defsNode.children).toEqual([])
    expect(globalThis.currentShape).toBeNull()

    undo()
    expect(globalThis.shapes).toEqual([child, sibling, frame])
    expect(frame.group.parentNode).toBe(svgNode)
    expect(frame.clipGroup.parentNode).toBe(svgNode)
    expect(frame.clipPath.parentNode).toBe(defsNode)
    expect(frame.containedShapes).toEqual([child])
    expect(child.parentFrame).toBe(frame)
    expect(child.group.parentNode).toBe(frame.clipGroup)

    redo()
    expect(globalThis.shapes).toEqual([child, sibling])
    expect(child.parentFrame).toBeNull()
    expect(child.group.parentNode).toBe(svgNode)
    expect(frame.group.parentNode).toBeNull()
    expect(frame.clipGroup.parentNode).toBeNull()
    expect(frame.clipPath.parentNode).toBeNull()
  })

  it.each([
    ['app keyboard Delete', () => { useAppKeyboardShortcuts(); dispatchDocEvent('keydown', keyEvent('Delete')) }],
    ['app keyboard Backspace', () => { useAppKeyboardShortcuts(); dispatchDocEvent('keydown', keyEvent('Backspace')) }],
    ['app context menu Delete', (shape) => { clickAppContextMenuDelete(shape) }],
    ['package EngineShortcuts Delete', () => { uninstallEngine = installEngineShortcuts({ setActiveTool() {}, activeTool: 'select' }); dispatchDocEvent('keydown', keyEvent('Delete')) }],
    ['package context menu Delete', (shape) => { clickPkgContextMenuDelete(shape) }],
  ])('%s restores a deleted child shape to its original frame and frameIndex on undo', (_label, triggerDelete) => {
    const first = makeRect('child-a', 10)
    const middle = makeRect('child-b', 50)
    const last = makeRect('child-c', 90)
    const frame = makeFrame('frame-parent', [first, middle, last])
    frame.isSelected = false
    middle.isSelected = true
    globalThis.currentShape = middle

    triggerDelete(middle)

    expect(globalThis.shapes).toEqual([first, last, frame])
    expect(frame.containedShapes).toEqual([first, last])
    expect(middle.parentFrame).toBeNull()
    expect(middle.group.parentNode).toBeNull()

    undo()
    expect(frame.containedShapes).toEqual([first, middle, last])
    expect(middle.parentFrame).toBe(frame)
    expect(middle.group.parentNode).toBe(frame.clipGroup)

    redo()
    expect(frame.containedShapes).toEqual([first, last])
    expect(middle.parentFrame).toBeNull()
    expect(middle.group.parentNode).toBeNull()
  })
})

describe('single-shape deletion edge cases', () => {
  it('deletes an empty regular frame and supports undo/redo without falling back to destroy()', () => {
    const frame = makeFrame('empty-frame', [])
    globalThis.currentShape = frame
    useAppKeyboardShortcuts()

    dispatchDocEvent('keydown', keyEvent('Delete'))
    expect(globalThis.shapes).toEqual([])
    expect(frame.group.parentNode).toBeNull()
    expect(frame.clipGroup.parentNode).toBeNull()
    expect(frame.clipPath.parentNode).toBeNull()
    expect(frame.destroyCalls).toBe(0)

    undo()
    expect(globalThis.shapes).toEqual([frame])
    expect(frame.clipGroup.parentNode).toBe(svgNode)
    expect(frame.clipPath.parentNode).toBe(defsNode)

    redo()
    expect(frame.destroyCalls).toBe(0)
    expect(globalThis.shapes).toEqual([])
    expect(frame.clipGroup.parentNode).toBeNull()
  })

  it('destroys diagram frames (_diagramType) and their generated children via app delete handlers', () => {
    const diagramNode = makeRect('diagram-node', 40)
    const diagramFrame = makeFrame('mermaid-frame', [diagramNode], { diagramType: 'mermaid' })
    globalThis.currentShape = diagramFrame

    useAppKeyboardShortcuts()
    dispatchDocEvent('keydown', keyEvent('Delete'))

    expect(diagramFrame.destroyCalls).toBe(1)
    expect(globalThis.shapes).toEqual([])
    expect(diagramFrame.group.parentNode).toBeNull()
    expect(diagramFrame.clipGroup.parentNode).toBeNull()
    expect(diagramFrame.clipPath.parentNode).toBeNull()
    expect(diagramNode.group.parentNode).toBeNull()
  })

  it('handles nested frames: deleting outer frame keeps inner frame clipGroup intact, and undo/redo round-trips', () => {
    const innerChild = makeRect('deep-child', 30)
    const innerFrame = makeFrame('inner-frame', [innerChild])
    const outerFrame = makeFrame('outer-frame', [innerFrame])
    globalThis.currentShape = outerFrame

    deleteSingleShape(outerFrame, globalThis)

    expect(globalThis.shapes).toEqual([innerChild, innerFrame])
    expect(innerFrame.parentFrame).toBeNull()
    expect(innerFrame.group.parentNode).toBe(svgNode)
    expect(innerFrame.clipGroup.parentNode).toBe(svgNode)
    expect(innerChild.parentFrame).toBe(innerFrame)
    expect(innerChild.group.parentNode).toBe(innerFrame.clipGroup)

    undo()
    expect(outerFrame.containedShapes).toEqual([innerFrame])
    expect(innerFrame.parentFrame).toBe(outerFrame)
    expect(innerFrame.clipGroup.parentNode).toBe(outerFrame.clipGroup)
    expect(innerChild.group.parentNode).toBe(innerFrame.clipGroup)

    redo()
    expect(innerFrame.parentFrame).toBeNull()
    expect(innerFrame.clipGroup.parentNode).toBe(svgNode)
    expect(innerChild.group.parentNode).toBe(innerFrame.clipGroup)
  })

  it('handles deleting a nested frame inside an outer frame and restores its membership on undo', () => {
    const sibling = makeRect('outer-sibling', 10)
    const innerChild = makeRect('inner-child', 50)
    const innerFrame = makeFrame('inner-frame', [innerChild])
    const outerFrame = makeFrame('outer-frame', [sibling, innerFrame])
    globalThis.currentShape = innerFrame

    deleteSingleShape(innerFrame, globalThis)

    expect(outerFrame.containedShapes).toEqual([sibling])
    expect(innerFrame.parentFrame).toBeNull()
    expect(innerFrame.group.parentNode).toBeNull()
    expect(innerFrame.clipGroup.parentNode).toBeNull()
    expect(innerChild.parentFrame).toBeNull()
    expect(innerChild.group.parentNode).toBe(svgNode)

    undo()
    expect(outerFrame.containedShapes).toEqual([sibling, innerFrame])
    expect(innerFrame.parentFrame).toBe(outerFrame)
    expect(innerFrame.clipGroup.parentNode).toBe(outerFrame.clipGroup)
    expect(innerFrame.containedShapes).toEqual([innerChild])
    expect(innerChild.parentFrame).toBe(innerFrame)
    expect(innerChild.group.parentNode).toBe(innerFrame.clipGroup)

    redo()
    expect(outerFrame.containedShapes).toEqual([sibling])
    expect(innerFrame.group.parentNode).toBeNull()
    expect(innerChild.parentFrame).toBeNull()
  })

  it('deletes standalone shape without parentFrame and preserves attached arrows on undo', () => {
    const box = makeRect('standalone-box', 200)
    const arrow = new Arrow({ x: 0, y: 0 }, { x: 200, y: 50 })
    arrow.attachedToEnd = { shape: box, side: 'left', offset: { x: 0, y: 50 } }
    arrow.updateAttachments()
    svgNode.appendChild(arrow.group)
    globalThis.shapes.push(arrow)
    globalThis.currentShape = box

    useAppKeyboardShortcuts()
    dispatchDocEvent('keydown', keyEvent('Delete'))

    expect(arrow.attachedToEnd).toBeNull()
    expect(globalThis.shapes).toEqual([arrow])

    undo()
    expect(globalThis.shapes).toEqual([box, arrow])
    expect(arrow.attachedToEnd?.shape).toBe(box)

    redo()
    expect(arrow.attachedToEnd).toBeNull()
    expect(globalThis.shapes).toEqual([arrow])
  })

  it('detaches arrows bound to a deleted regular frame and restores them on undo', () => {
    const frame = makeFrame('bound-frame', [])
    const arrow = new Arrow({ x: 400, y: 100 }, { x: 150, y: 100 })
    arrow.attachedToEnd = { shape: frame, side: 'right', offset: { x: 0, y: 0 } }
    arrow.updateAttachments()
    svgNode.appendChild(arrow.group)
    globalThis.shapes.push(arrow)
    globalThis.currentShape = frame

    useAppKeyboardShortcuts()
    dispatchDocEvent('keydown', keyEvent('Delete'))

    expect(arrow.attachedToEnd).toBeNull()
    expect(globalThis.shapes).toEqual([arrow])

    undo()
    expect(globalThis.shapes).toEqual([frame, arrow])
    expect(arrow.attachedToEnd?.shape).toBe(frame)

    redo()
    expect(arrow.attachedToEnd).toBeNull()
    expect(globalThis.shapes).toEqual([arrow])
  })

  it('preserves frame cleanup when app ContextMenu defers deletion via linked-document confirmation', () => {
    const child = makeRect('linked-child')
    const frame = makeFrame('linked-frame', [child])
    globalThis.currentShape = frame

    let confirmedCallback = null
    let requestedTargets = null
    globalThis.__requestLinkedShapeDeletion = (targets, onConfirm) => {
      requestedTargets = targets
      confirmedCallback = onConfirm
      return true
    }

    clickAppContextMenuDelete(frame)
    // Deletion must wait until confirmation callback runs.
    expect(requestedTargets).toEqual([frame])
    expect(globalThis.shapes).toContain(frame)

    // Simulate user clicking Confirm after ContextMenu already closed and cleared targetShape.
    globalThis.currentShape = null
    confirmedCallback()

    expect(globalThis.shapes).toEqual([child])
    expect(child.parentFrame).toBeNull()
    expect(frame.clipGroup.parentNode).toBeNull()
    expect(frame.clipPath.parentNode).toBeNull()
  })
})

describe('production Frame class integration', () => {
  it('releases children and cleans clipGroup/clipPath when deleting a real Frame via app Delete, then restores cleanly on undo/redo', () => {
    const child = makeRect('real-child', 25)
    const sibling = makeRect('real-outside', 420)
    const frame = new Frame(0, 0, 300, 200, { frameName: 'Real Frame' })
    globalThis.shapes.push(frame)
    frame.addShapeToFrame(child)
    globalThis.currentShape = frame

    useAppKeyboardShortcuts()
    dispatchDocEvent('keydown', keyEvent('Delete'))

    expect(globalThis.shapes).toEqual([child, sibling])
    expect(frame.containedShapes).toEqual([])
    expect(child.parentFrame).toBeNull()
    expect(child.group.parentNode).toBe(svgNode)
    expect(frame.group.parentNode).toBeNull()
    expect(frame.clipGroup.parentNode).toBeNull()
    expect(frame.clipPath.parentNode).toBeNull()
    expect(defsNode.children.includes(frame.clipPath)).toBe(false)

    undo()
    expect(globalThis.shapes).toEqual([child, sibling, frame])
    expect(frame.containedShapes).toEqual([child])
    expect(child.parentFrame).toBe(frame)
    expect(child.group.parentNode).toBe(frame.clipGroup)
    expect(frame.group.parentNode).toBe(svgNode)
    expect(frame.clipGroup.parentNode).toBe(svgNode)
    expect(frame.clipPath.parentNode).toBe(defsNode)

    redo()
    expect(globalThis.shapes).toEqual([child, sibling])
    expect(child.parentFrame).toBeNull()
    expect(child.group.parentNode).toBe(svgNode)
    expect(frame.clipGroup.parentNode).toBeNull()
    expect(frame.clipPath.parentNode).toBeNull()
  })

  it('restores a deleted child inside a real Frame to its original frameIndex and DOM order', () => {
    const frame = new Frame(0, 0, 400, 300)
    globalThis.shapes.push(frame)
    const first = makeRect('real-a', 10)
    const middle = makeRect('real-b', 60)
    const last = makeRect('real-c', 110)
    frame.addShapeToFrame(first)
    frame.addShapeToFrame(middle)
    frame.addShapeToFrame(last)
    middle.isSelected = true
    globalThis.currentShape = middle

    clickAppContextMenuDelete(middle)

    expect(frame.containedShapes).toEqual([first, last])
    expect(middle.parentFrame).toBeNull()
    expect(frame.clipGroup.children).toEqual([first.group, last.group])

    undo()
    expect(frame.containedShapes).toEqual([first, middle, last])
    expect(middle.parentFrame).toBe(frame)
    expect(middle.group.parentNode).toBe(frame.clipGroup)
    expect(frame.clipGroup.children).toEqual([first.group, middle.group, last.group])

    redo()
    expect(frame.containedShapes).toEqual([first, last])
    expect(middle.parentFrame).toBeNull()
    expect(frame.clipGroup.children).toEqual([first.group, last.group])
  })

  it('preserves nested real Frame ordering (both group and clipGroup) before sibling shapes on undo/redo', () => {
    const outerFrame = new Frame(0, 0, 500, 400, { frameName: 'Outer' })
    globalThis.shapes.push(outerFrame)
    const deepChild = makeRect('deep-real-child', 30)
    const innerFrame = new Frame(20, 20, 200, 150, { frameName: 'Inner' })
    globalThis.shapes.push(innerFrame)
    innerFrame.addShapeToFrame(deepChild)
    const outerSibling = makeRect('outer-sibling', 260)

    outerFrame.addShapeToFrame(innerFrame)
    outerFrame.addShapeToFrame(outerSibling)
    expect(outerFrame.containedShapes).toEqual([innerFrame, outerSibling])
    expect(outerFrame.clipGroup.children).toEqual([
      innerFrame.group,
      innerFrame.clipGroup,
      outerSibling.group,
    ])

    globalThis.currentShape = innerFrame
    useAppKeyboardShortcuts()
    dispatchDocEvent('keydown', keyEvent('Backspace'))

    expect(outerFrame.containedShapes).toEqual([outerSibling])
    expect(innerFrame.parentFrame).toBeNull()
    expect(innerFrame.group.parentNode).toBeNull()
    expect(innerFrame.clipGroup.parentNode).toBeNull()
    expect(innerFrame.clipPath.parentNode).toBeNull()
    expect(deepChild.parentFrame).toBeNull()
    expect(deepChild.group.parentNode).toBe(svgNode)

    undo()
    expect(outerFrame.containedShapes).toEqual([innerFrame, outerSibling])
    expect(innerFrame.parentFrame).toBe(outerFrame)
    expect(innerFrame.containedShapes).toEqual([deepChild])
    expect(deepChild.parentFrame).toBe(innerFrame)
    expect(deepChild.group.parentNode).toBe(innerFrame.clipGroup)
    expect(outerFrame.clipGroup.children).toEqual([
      innerFrame.group,
      innerFrame.clipGroup,
      outerSibling.group,
    ])

    redo()
    expect(outerFrame.containedShapes).toEqual([outerSibling])
    expect(deepChild.parentFrame).toBeNull()
    expect(deepChild.group.parentNode).toBe(svgNode)
    expect(innerFrame.clipGroup.parentNode).toBeNull()
    expect(innerFrame.clipPath.parentNode).toBeNull()
  })

  it('keeps nested real Frame hierarchy intact when deleting and undoing/redoing the outer Frame', () => {
    const outerFrame = new Frame(0, 0, 500, 400, { frameName: 'Outer' })
    const innerFrame = new Frame(20, 20, 200, 150, { frameName: 'Inner' })
    const deepChild = makeRect('deep-child-2', 30)
    globalThis.shapes.push(outerFrame, innerFrame)
    innerFrame.addShapeToFrame(deepChild)
    outerFrame.addShapeToFrame(innerFrame)

    globalThis.currentShape = outerFrame
    useAppKeyboardShortcuts()
    dispatchDocEvent('keydown', keyEvent('Delete'))

    expect(globalThis.shapes).toEqual([deepChild, innerFrame])
    expect(innerFrame.parentFrame).toBeNull()
    expect(innerFrame.group.parentNode).toBe(svgNode)
    expect(innerFrame.clipGroup.parentNode).toBe(svgNode)
    expect(deepChild.parentFrame).toBe(innerFrame)
    expect(deepChild.group.parentNode).toBe(innerFrame.clipGroup)

    undo()
    expect(outerFrame.containedShapes).toEqual([innerFrame])
    expect(innerFrame.parentFrame).toBe(outerFrame)
    expect(innerFrame.group.parentNode).toBe(outerFrame.clipGroup)
    expect(innerFrame.clipGroup.parentNode).toBe(outerFrame.clipGroup)
    expect(deepChild.group.parentNode).toBe(innerFrame.clipGroup)

    redo()
    expect(innerFrame.parentFrame).toBeNull()
    expect(innerFrame.group.parentNode).toBe(svgNode)
    expect(innerFrame.clipGroup.parentNode).toBe(svgNode)
    expect(deepChild.group.parentNode).toBe(innerFrame.clipGroup)
  })

  it('destroys a real diagram Frame (_diagramType) and its contained nodes via ContextMenu Delete', () => {
    const diagramFrame = new Frame(10, 10, 320, 220, { frameName: 'Mermaid' })
    diagramFrame._diagramType = 'mermaid'
    globalThis.shapes.push(diagramFrame)
    const diagramNode = makeRect('mermaid-node', 40)
    diagramFrame.addShapeToFrame(diagramNode)
    globalThis.currentShape = diagramFrame

    clickAppContextMenuDelete(diagramFrame)

    expect(globalThis.shapes).toEqual([])
    expect(diagramFrame.containedShapes).toEqual([])
    expect(diagramFrame.group.parentNode).toBeNull()
    expect(diagramFrame.clipGroup.parentNode).toBeNull()
    expect(diagramFrame.clipPath.parentNode).toBeNull()
    expect(diagramNode.group.parentNode).toBeNull()
    expect(diagramNode.parentFrame).toBeNull()
  })
})
