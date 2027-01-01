import { describe, expect, it, vi } from 'vitest'

globalThis.document = {
  addEventListener: vi.fn(),
  getElementById: () => null,
  querySelectorAll: () => [],
  body: { classList: { contains: () => true } },
}
globalThis.window = {}
globalThis.svg = {
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
  querySelector: () => null,
  appendChild: vi.fn(),
  style: {},
}
globalThis.rough = { svg: () => ({}) }

const { TextShape } = await import('../../src/shapes/TextShape.js')
const { CodeShape } = await import('../../src/shapes/CodeShape.js')
const { placeShapeData, serializeShape } = await import('../../src/core/CopyPaste.js')

const BBOX = { x: 4, y: -20, width: 250, height: 30 }

/** The browser's view of a transform attribute, as [a, b, c, d, e, f]. */
function matrixOf(transform) {
  const args = (name) => transform.match(new RegExp(`${name}\\(([^)]*)\\)`))?.[1].split(/[\s,]+/).map(Number)
  const matrix = args('matrix')
  if (matrix) return matrix
  const [x, y] = args('translate') || [0, 0]
  const [angle, cx = 0, cy = 0] = args('rotate') || [0]
  const cos = Math.cos(angle * Math.PI / 180)
  const sin = Math.sin(angle * Math.PI / 180)
  return [cos, sin, -sin, cos, x + cx - (cx * cos - cy * sin), y + cy - (cx * sin + cy * cos)]
}

function createGroup(transform) {
  const attributes = { id: 'shape', transform }
  const text = { getBBox: () => BBOX, setAttribute() {}, hasAttribute: () => false }
  const group = {
    attributes,
    getAttribute: (name) => attributes[name] ?? null,
    setAttribute: (name, value) => { attributes[name] = String(value) },
    querySelector: (selector) => (selector === 'text' ? text : null),
    transform: { baseVal: { consolidate: () => {
      const [a, b, c, d, e, f] = matrixOf(attributes.transform)
      return { matrix: { a, b, c, d, e, f } }
    } } },
  }
  group.cloneNode = () => Object.assign(createGroup(attributes.transform), { outerHTML: '<g></g>' })
  return group
}

/** Where the centre of the content is drawn on the canvas. */
function drawnCenter(group) {
  const [a, b, c, d, e, f] = matrixOf(group.getAttribute('transform'))
  const x = BBOX.x + BBOX.width / 2
  const y = BBOX.y + BBOX.height / 2
  return { x: a * x + c * y + e, y: b * x + d * y + f }
}

const PIVOT = `${BBOX.x + BBOX.width / 2}, ${BBOX.y + BBOX.height / 2}`

describe.each([['text', TextShape], ['code', CodeShape]])('rotated %s placement (#393)', (_type, Shape) => {
  it.each([0, 90, -37.5])('moves by exactly the nudge at %s degrees', (angle) => {
    const group = createGroup(`translate(200, 120) rotate(${angle}, ${PIVOT})`)
    const shape = new Shape(group)
    const start = drawnCenter(group)
    for (let i = 0; i < 3; i += 1) shape.move(1, 0)
    shape.move(0, 10)
    expect(drawnCenter(group).x).toBeCloseTo(start.x + 3, 6)
    expect(drawnCenter(group).y).toBeCloseTo(start.y + 10, 6)
    expect(shape.rotation).toBeCloseTo(angle, 6)
    expect([shape.x, shape.y]).toEqual([203, 130])
  })

  it('stays in place when its own x, y and rotation are written back', () => {
    const group = createGroup(`translate(200, 120) rotate(90, ${PIVOT})`)
    const shape = new Shape(group)
    const start = drawnCenter(group)
    const { x, y, rotation } = shape
    Object.assign(shape, { x, y, rotation })
    expect(drawnCenter(group).x).toBeCloseTo(start.x, 6)
    expect(drawnCenter(group).y).toBeCloseTo(start.y, 6)
  })

  it.each([
    ['another pivot', () => 'translate(200, 120) rotate(90, 0, 0)'],
    ['a consolidated matrix', () => `matrix(${matrixOf(`translate(200, 120) rotate(90, ${PIVOT})`).join(' ')})`],
  ])('moves correctly from %s', (_name, transform) => {
    const group = createGroup(transform())
    const shape = new Shape(group)
    const start = drawnCenter(group)
    shape.move(1, 0)
    expect(drawnCenter(group).x).toBeCloseTo(start.x + 1, 6)
    expect(drawnCenter(group).y).toBeCloseTo(start.y, 6)
    expect(shape.rotation).toBeCloseTo(90, 6)
  })

  it('pastes a copy at the requested offset', () => {
    const group = createGroup(`translate(200, 120) rotate(90, ${PIVOT})`)
    const start = drawnCenter(group)
    const data = serializeShape(new Shape(group))
    const pasted = createGroup('')
    vi.stubGlobal('shapes', [])
    vi.stubGlobal('currentShape', null)
    // Paste parses clipboard markup in an inert document (SafeMarkup), then imports it.
    vi.stubGlobal('DOMParser', class { parseFromString() { return { querySelector: (sel) => (sel === 'g' ? pasted : null) } } })
    document.importNode = (node) => node
    document.getElementById = () => globalThis.svg
    globalThis.window.svg = globalThis.svg
    placeShapeData([data], 20, 30)
    expect(drawnCenter(pasted).x).toBeCloseTo(start.x + 20, 6)
    expect(drawnCenter(pasted).y).toBeCloseTo(start.y + 30, 6)
    vi.unstubAllGlobals()
  })
})
