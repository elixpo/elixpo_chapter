import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import rough from 'roughjs'

function createMockNode(name) {
  const attributes = new Map()
  return {
    tagName: name,
    nodeName: name,
    children: [],
    parentNode: null,
    style: {},
    dataset: {},
    textContent: '',
    innerHTML: '',
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains: () => false,
    },
    get firstChild() { return this.children[0] || null },
    get childNodes() { return this.children },
    setAttribute(key, value) { attributes.set(key, String(value)) },
    getAttribute(key) { return attributes.get(key) ?? null },
    removeAttribute(key) { attributes.delete(key) },
    appendChild(child) { return this.insertBefore(child, null) },
    insertBefore(child, before) {
      child.parentNode?.removeChild(child)
      const index = before ? this.children.indexOf(before) : this.children.length
      this.children.splice(index, 0, child)
      child.parentNode = this
      return child
    },
    removeChild(child) {
      this.children = this.children.filter((candidate) => candidate !== child)
      child.parentNode = null
      return child
    },
    remove() { this.parentNode?.removeChild(this) },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true },
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, width: 1280, height: 720 }),
    getBBox: () => ({ x: 0, y: 0, width: 100, height: 40 }),
    getScreenCTM: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, inverse: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) }),
    createSVGPoint: () => ({ x: 0, y: 0, matrixTransform: () => ({ x: 0, y: 0 }) }),
    setPointerCapture() {},
    releasePointerCapture() {},
  }
}

const svgNode = createMockNode('svg')

globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: (name) => createMockNode(name),
  createElementNS: (_namespace, name) => createMockNode(name),
  documentElement: createMockNode('html'),
  body: createMockNode('body'),
  head: createMockNode('head'),
}

globalThis.window = globalThis
Object.assign(globalThis.window, {
  currentZoom: 1,
  svg: svgNode,
  shapes: [],
  innerWidth: 1280,
  innerHeight: 720,
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() { return true },
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
})
globalThis.rough = rough
globalThis.svg = svgNode
globalThis.shapes = globalThis.window.shapes
globalThis.currentShape = null
globalThis.DOMMatrix ??= class DOMMatrix {}
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)

describe('SketchEngine.lixscript.execute()', () => {
  let engine

  beforeAll(async () => {
    const { createSketchEngine } = await import('../../src/index.js')
    engine = createSketchEngine(svgNode)
    await engine.init()
    expect(window.__lixscriptExecute).toBe(engine.lixscript.execute)
  })

  beforeEach(() => {
    window.shapes.length = 0
  })

  it('executes and renders a valid LixScript program with shape references', () => {
    const result = engine.lixscript.execute(`
      rect start at 200, 60 size 200x65 {
        stroke: #4A90D9
        label: "Start"
      }

      rect end at start.x, start.bottom + 150 size 200x65 {
        stroke: #2ECC71
        label: "End"
      }

      arrow a1 from start.bottom to end.top {
        stroke: #e0e0e0
      }
    `)

    expect(result.success).toBe(true)
    expect(result.errors).toEqual([])
    expect(result.shapesCreated).toBeGreaterThanOrEqual(3)

    const rects = window.shapes.filter((s) => s.shapeName === 'rectangle')
    expect(rects).toHaveLength(2)
    expect(rects[0]).toMatchObject({ x: 200, y: 60, width: 200, height: 65 })
    expect(rects[1]).toMatchObject({ x: 200, y: 275, width: 200, height: 65 })
  })

  it('returns structured errors instead of throwing on invalid LixScript', () => {
    const result = engine.lixscript.execute('paint the canvas')

    expect(result.success).toBe(false)
    expect(result.shapesCreated).toBe(0)
    expect(result.errors).toEqual([
      { line: 1, message: 'Unrecognized syntax: paint the canvas' },
    ])
  })
})
