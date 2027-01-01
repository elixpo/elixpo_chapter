import { describe, expect, it } from 'vitest'

function node(name) {
  const attributes = new Map()
  return {
    name,
    children: [],
    parentNode: null,
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, contains: () => false },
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
      this.children = this.children.filter(candidate => candidate !== child)
      child.parentNode = null
      return child
    },
    remove() { this.parentNode?.removeChild(this) },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getBBox: () => ({ x: 0, y: 0, width: 10, height: 10 }),
  }
}

const svgNode = node('svg')
const roughCanvas = {
  path: () => node('path'),
  line: () => node('line'),
  rectangle: () => node('rectangle'),
  ellipse: () => node('ellipse'),
}

globalThis.document = {
  addEventListener() {},
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: node,
  createElementNS: (_namespace, name) => node(name),
  documentElement: node('html'),
  body: node('body'),
}
globalThis.window = { currentZoom: 1, svg: svgNode, shapes: [], addEventListener() {}, dispatchEvent() {} }
globalThis.svg = svgNode
globalThis.shapes = window.shapes
globalThis.currentShape = null
globalThis.currentZoom = 1
globalThis.rough = { svg: () => roughCanvas }

const { createShapeFromData } = await import('../../src/core/SceneSerializer.js')

describe('loaded shapes are drawn as they were saved', () => {
  it.each([
    ['rectangle', { x: 10, y: 20, width: 200, height: 60 }],
    ['circle', { x: 100, y: 50, rx: 80, ry: 30 }],
    ['freehandStroke', { points: [[0, 0, 0.5], [50, 10, 0.5], [100, 0, 0.5]] }],
  ])('keeps a %s rotated', (type, geometry) => {
    const shape = createShapeFromData({ type, shapeID: type, rotation: 35, options: {}, ...geometry })
    expect(shape.group.getAttribute('transform')).toContain('rotate(35')
  })

  it('keeps a line curved', () => {
    const line = createShapeFromData({
      type: 'line',
      shapeID: 'line',
      startPoint: { x: 0, y: 0 },
      endPoint: { x: 100, y: 0 },
      controlPoint: { x: 50, y: -80 },
      isCurved: true,
      options: {},
    })
    const paths = line.group.children.map(child => child.getAttribute('d'))
    expect(paths).toContain('M 0 0 Q 50 -80 100 0')
  })
})