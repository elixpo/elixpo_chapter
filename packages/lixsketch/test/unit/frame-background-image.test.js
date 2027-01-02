import { beforeEach, describe, expect, it } from 'vitest'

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
    get nextSibling() {
      const siblings = this.parentNode?.children || []
      return siblings[siblings.indexOf(this) + 1] || null
    },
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
globalThis.document = {
  addEventListener() {},
  getElementById: id => (id === 'freehand-canvas' ? svgNode : null),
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
globalThis.rough = { svg: () => ({}) }

const { createShapeFromData, serializeShapeData } = await import('../../src/core/SceneSerializer.js')
const { placeShapeData, serializeShape: copyShape } = await import('../../src/core/CopyPaste.js')
const { compileLixSketch, sceneToLixSketch } = await import('../../src/core/LixSketchFormat.js')
const { collectAssetRefs, extractInlineAssets, inlineAssets } = await import('../../src/core/ScenePersistence.js')
const { docFromScene, docToScene, withoutFrameImages } = await import('../../src/core/collab/index.js')
const { Frame } = await import('../../src/shapes/Frame.js')

const IMAGE = `data:image/png;base64,${'QUJD'.repeat(600)}`

function makeFrame(image = IMAGE, fit = 'contain') {
  const frame = new Frame(10, 20, 320, 220, { frameName: 'Cover', rotation: 15 })
  if (image) frame.setImageFromURL(image, fit)
  return frame
}

function drawnImage(frame) {
  return frame.group.children.find(child => child.name === 'image') || null
}

function sceneWith(...shapes) {
  return { format: 'lixsketch', version: 1, name: 'Board', shapes }
}

describe('frame background image', () => {
  beforeEach(() => { window.shapes.length = 0 })

  it('is saved and drawn again on load', () => {
    const data = JSON.parse(JSON.stringify(serializeShapeData(makeFrame())))
    expect(data).toMatchObject({ imageURL: IMAGE, imageFit: 'contain' })

    const image = drawnImage(createShapeFromData(data))
    expect(image.getAttribute('href')).toBe(IMAGE)
    expect(image.getAttribute('preserveAspectRatio')).toBe('xMidYMid meet')
    expect(image.getAttribute('transform')).toContain('rotate(15')
  })

  it('adds nothing to frames that have no image', () => {
    const removed = makeFrame()
    removed.setImageFromURL(null)
    for (const frame of [makeFrame(null), removed]) {
      const data = serializeShapeData(frame)
      expect(data).not.toHaveProperty('imageURL')
      expect(data).not.toHaveProperty('imageFit')
      expect(drawnImage(createShapeFromData(data))).toBeNull()
    }
  })

  it('is kept when the frame is copied', () => {
    const [copy] = placeShapeData([copyShape(makeFrame())], 30, 30)
    const image = drawnImage(copy)
    expect(image.getAttribute('href')).toBe(IMAGE)
    expect(image.getAttribute('x')).toBe('40')
    expect(copy._frameImageFit).toBe('contain')
  })

  it('round-trips through a .lixsketch file as an asset', () => {
    const scene = sceneWith(serializeShapeData(makeFrame()))
    const text = sceneToLixSketch(scene)
    expect(text).toMatch(/imageURL: "?lixasset:img-/)
    expect(text).toContain('imageFit: contain')
    expect(text.split(IMAGE)).toHaveLength(2) // stored once, in the asset line

    const { scene: back, errors } = compileLixSketch(text)
    expect(errors).toEqual([])
    expect(back.shapes[0]).toMatchObject({ imageURL: IMAGE, imageFit: 'contain' })
    expect(back.shapes[0].options).not.toHaveProperty('imageURL')
  })

  it('is split out of the local save body and shared with an identical image', () => {
    const frame = serializeShapeData(makeFrame())
    const scene = sceneWith(frame, { shapeID: 'img', type: 'image', href: IMAGE })
    const { scene: stripped, assets } = extractInlineAssets(scene)
    expect(assets.size).toBe(1)
    expect(stripped.shapes[0].imageURL).toMatch(/^lixasset:/)
    expect(JSON.stringify(stripped)).not.toContain('data:image')
    expect(collectAssetRefs(stripped)).toEqual(new Set(assets.keys()))
    expect(inlineAssets(JSON.parse(JSON.stringify(stripped)), id => assets.get(id)))
      .toEqual({ scene, missing: [] })
  })
  it('is shared in a live room, and can be left out of an oversized snapshot', () => {
    const scene = sceneWith(
      serializeShapeData(makeFrame()),
      { shapeID: 'img', type: 'image', href: IMAGE, parentFrame: null, groupId: null, docBlockIds: [] },
    )
    const doc = docFromScene(scene)
    expect(docToScene(doc).shapes[0]).toMatchObject({ imageURL: IMAGE, imageFit: 'contain' })

    const before = JSON.stringify(doc)
    const [frame, image] = docToScene(withoutFrameImages(doc)).shapes
    expect(JSON.stringify(doc)).toBe(before)
    expect(frame).toMatchObject({ type: 'frame', frameName: 'Cover', width: 320 })
    expect(frame).not.toHaveProperty('imageURL')
    expect(frame).not.toHaveProperty('imageFit')
    expect(image.href).toBe(IMAGE)
  })
})
