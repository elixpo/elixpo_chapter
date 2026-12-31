import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const APP_CONTEXT_MENU = resolve(import.meta.dirname, '../../../../src/components/canvas/ContextMenu.jsx')
const PKG_CONTEXT_MENU = resolve(import.meta.dirname, '../../src/react/components/canvas/ContextMenu.jsx')

describe('ContextMenu clipboard exports', () => {
  it('app ContextMenu reuses theme-aware canvasExport helpers without hardcoded #121212', () => {
    const source = readFileSync(APP_CONTEXT_MENU, 'utf8')

    expect(source).toContain("import { createExportSVG, renderExportCanvas, canvasToLosslessPNG } from '@/utils/canvasExport'")
    expect(source).not.toContain('#121212')
    expect(source).not.toContain('function getCleanSVG()')
    expect(source).not.toContain('function renderToCanvas(')
    expect(source).toContain('createExportSVG(currentTheme, currentTheme, canvasBackground)')
    expect(source).toContain("createExportSVG('transparent', currentTheme, canvasBackground)")
    expect(source).toContain('renderExportCanvas(clone, 2)')
    expect(source).toContain('canvasToLosslessPNG(canvas)')
  })

  it('package ContextMenu strips grid overlay, resets inline background, uses active theme background, and sizes SVG', () => {
    const source = readFileSync(PKG_CONTEXT_MENU, 'utf8')

    expect(source).toContain("import { DEFAULT_CANVAS_BACKGROUNDS } from '../../utils/canvasBackgrounds'")
    expect(source).not.toContain('#121212')
    expect(source).toContain('[fill="url(#grid-large)"]')
    expect(source).toContain("clone.style.background = 'none'")
    expect(source).toContain("clone.style.backgroundColor = 'transparent'")
    expect(source).toContain("clone.setAttribute('width', width)")
    expect(source).toContain("clone.setAttribute('height', height)")
    expect(source).toContain("ctx.imageSmoothingQuality = 'high'")
    expect(source).toContain('renderToCanvas(clone, 2, getActiveCanvasBackground())')
  })
})
