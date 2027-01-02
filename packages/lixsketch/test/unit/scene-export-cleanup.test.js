import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installGlobals, makeNode, uninstallGlobals } from '../helpers/mockShapes.js'

vi.mock('../../src/shapes/Rectangle.js', async () => (await import('../helpers/mockShapes.js')).modules.Rectangle)
vi.mock('../../src/shapes/Circle.js', async () => (await import('../helpers/mockShapes.js')).modules.Circle)
vi.mock('../../src/shapes/Line.js', async () => (await import('../helpers/mockShapes.js')).modules.Line)
vi.mock('../../src/shapes/Arrow.js', async () => (await import('../helpers/mockShapes.js')).modules.Arrow)
vi.mock('../../src/shapes/FreehandStroke.js', async () => (await import('../helpers/mockShapes.js')).modules.FreehandStroke)
vi.mock('../../src/shapes/Frame.js', async () => (await import('../helpers/mockShapes.js')).modules.Frame)
vi.mock('../../src/shapes/TextShape.js', async () => (await import('../helpers/mockShapes.js')).modules.TextShape)
vi.mock('../../src/shapes/CodeShape.js', async () => (await import('../helpers/mockShapes.js')).modules.CodeShape)
vi.mock('../../src/shapes/IconShape.js', async () => (await import('../helpers/mockShapes.js')).modules.IconShape)
vi.mock('../../src/shapes/ImageShape.js', async () => (await import('../helpers/mockShapes.js')).modules.ImageShape)
vi.mock('../../src/core/UndoRedo.js', () => ({ clearUndoHistory: vi.fn(), pushCanvasResetAction: vi.fn() }))

const serializer = await import('../../src/core/SceneSerializer.js')

describe('SceneSerializer export cleanup and theme background', () => {
  beforeEach(() => {
    installGlobals(vi)
  })

  afterEach(() => {
    uninstallGlobals()
  })

  it('strips selection handles, anchors, outlines, and grid overlay from cloned export SVG', () => {
    const removed = []
    const removableClasses = [
      { selector: '.anchor' },
      { selector: '.rotate-anchor' },
      { selector: '.resize-anchor' },
      { selector: '.rotation-anchor' },
      { selector: '.selection-outline' },
      { selector: '[fill="url(#grid-large)"]' },
      { selector: '[data-selection]' },
    ].map((item) => ({
      ...item,
      remove() {
        removed.push(item.selector)
      },
    }))

    const clone = {
      style: { background: '#121212', backgroundColor: '#121212' },
      querySelectorAll(selector) {
        expect(selector).toContain('.anchor')
        expect(selector).toContain('.selection-outline')
        expect(selector).toContain('[fill="url(#grid-large)"]')
        return removableClasses
      },
    }
    const sourceSvg = {
      cloneNode(deep) {
        expect(deep).toBe(true)
        return clone
      },
    }

    const result = serializer.createCleanSceneExportSVG(sourceSvg)
    expect(result).toBe(clone)
    expect(removed).toHaveLength(7)
    expect(clone.style.background).toBe('none')
    expect(clone.style.backgroundColor).toBe('transparent')
  })

  it('resolves active store background or light/dark theme default instead of hardcoded #121212', () => {
    globalThis.document.body = { classList: { contains: () => false } }
    expect(serializer.resolveSceneExportBackground()).toBe('#ffffff')

    globalThis.document.body = { classList: { contains: () => true } }
    expect(serializer.resolveSceneExportBackground()).toBe('#121212')

    globalThis.window.__sketchStoreApi = {
      getState: () => ({ canvasBackground: '#f5f0e6' }),
    }
    expect(serializer.resolveSceneExportBackground()).toBe('#f5f0e6')
  })

  it('handles blocked popup windows safely in exportAsPDF', () => {
    const svg = makeNode('svg')
    svg.querySelectorAll = () => []
    svg.style = {}
    svg.cloneNode = () => ({
      style: {},
      querySelectorAll: () => [],
    })
    globalThis.window.svg = svg
    globalThis.window.open = vi.fn(() => null)
    globalThis.XMLSerializer = class {
      serializeToString() {
        return '<svg />'
      }
    }

    expect(() => serializer.exportAsPDF()).not.toThrow()
    expect(globalThis.window.open).toHaveBeenCalledWith('', '_blank')
    delete globalThis.XMLSerializer
  })
})
