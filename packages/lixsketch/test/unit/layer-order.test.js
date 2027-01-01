import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  bringForward,
  bringToFront,
  initLayerOrder,
  sendBackward,
  sendToBack,
} from '../../src/core/LayerOrder.js'

// Small DOM double with real sibling ordering, including move semantics.
function makeNode(name) {
  return {
    name,
    children: [],
    parentNode: null,
    get firstChild() { return this.children[0] || null },
    get nextSibling() {
      const siblings = this.parentNode?.children
      return siblings?.[siblings.indexOf(this) + 1] || null
    },
    appendChild(child) { return this.insertBefore(child, null) },
    removeChild(child) {
      this.children.splice(this.children.indexOf(child), 1)
      child.parentNode = null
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
  }
}

function makeShape(name, parent, isFrame = false) {
  const group = makeNode(name)
  parent.appendChild(group)
  const shape = { name, group }
  if (isFrame) {
    shape.clipGroup = makeNode(name + '-contents')
    parent.appendChild(shape.clipGroup)
  }
  return shape
}

function order(parent) {
  return parent.children.map((child) => child.name)
}

describe('LayerOrder', () => {
  let svg
  let back
  let middle
  let front

  beforeEach(() => {
    svg = makeNode('svg')
    back = makeShape('back', svg)
    middle = makeShape('middle', svg)
    front = makeShape('front', svg)
    globalThis.window = { shapes: [back, middle, front] }
  })

  afterEach(() => {
    delete globalThis.window
  })

  it('moves a shape forward by one layer', () => {
    bringForward(back)

    expect(window.shapes).toEqual([middle, back, front])
    expect(order(svg)).toEqual(['middle', 'back', 'front'])
  })

  it('moves a shape backward by one layer', () => {
    sendBackward(front)

    expect(window.shapes).toEqual([back, front, middle])
    expect(order(svg)).toEqual(['back', 'front', 'middle'])
  })

  it('moves shapes to the front and back boundaries', () => {
    bringToFront(back)
    expect(window.shapes).toEqual([middle, front, back])
    expect(order(svg)).toEqual(['middle', 'front', 'back'])

    sendToBack(back)
    expect(window.shapes).toEqual([back, middle, front])
    expect(order(svg)).toEqual(['back', 'middle', 'front'])
  })

  it('exposes the layer helpers for canvas controls', () => {
    initLayerOrder()

    expect(window.__layerOrder).toEqual({
      bringForward,
      sendBackward,
      bringToFront,
      sendToBack,
    })
  })

  it('brings a filled frame in front without painting its background over its children', () => {
    const frame = makeShape('frame', svg, true)
    const child = makeShape('child', frame.clipGroup)
    window.shapes.splice(1, 0, frame, child)

    bringToFront(frame)

    expect(order(svg)).toEqual(['back', 'middle', 'front', 'frame', 'frame-contents'])
    expect(child.group.parentNode).toBe(frame.clipGroup)
  })

  it('keeps a frame background directly below its contents in all four operations', () => {
    const frame = makeShape('frame', svg, true)
    const child = makeShape('child', frame.clipGroup)
    window.shapes.push(frame, child)

    sendToBack(frame)
    expect(order(svg)).toEqual(['frame', 'frame-contents', 'back', 'middle', 'front'])

    bringForward(frame)
    expect(order(svg)).toEqual(['back', 'frame', 'frame-contents', 'middle', 'front'])

    sendBackward(frame)
    expect(order(svg)).toEqual(['frame', 'frame-contents', 'back', 'middle', 'front'])

    bringToFront(frame)
    expect(order(svg)).toEqual(['back', 'middle', 'front', 'frame', 'frame-contents'])
    expect(order(frame.clipGroup)).toEqual(['child'])
    expect(child.group.parentNode).toBe(frame.clipGroup)
  })

  it('moves a regular shape past both groups of a neighbouring frame', () => {
    const frame = makeShape('frame', svg, true)
    window.shapes.push(frame)

    bringForward(front)
    expect(order(svg)).toEqual(['back', 'middle', 'frame', 'frame-contents', 'front'])

    sendBackward(front)
    expect(order(svg)).toEqual(['back', 'middle', 'front', 'frame', 'frame-contents'])
  })

  it('keeps sibling nested frames and their contents within the enclosing frame', () => {
    const frame = makeShape('frame', svg, true)
    const nested = makeShape('nested', frame.clipGroup, true)
    const child = makeShape('child', nested.clipGroup)
    const sibling = makeShape('sibling', frame.clipGroup)
    window.shapes.push(frame, nested, child, sibling)

    bringForward(nested)
    expect(order(frame.clipGroup)).toEqual(['sibling', 'nested', 'nested-contents'])
    expect(order(nested.clipGroup)).toEqual(['child'])

    sendBackward(nested)
    expect(order(frame.clipGroup)).toEqual(['nested', 'nested-contents', 'sibling'])
    expect(order(svg)).toEqual(['back', 'middle', 'front', 'frame', 'frame-contents'])
  })

  it('does not split adjacent frames when bringing one forward', () => {
    const first = makeShape('first', svg, true)
    const second = makeShape('second', svg, true)
    window.shapes.push(first, second)

    bringForward(first)
    expect(order(svg)).toEqual(['back', 'middle', 'front', 'second', 'second-contents', 'first', 'first-contents'])
  })
})
