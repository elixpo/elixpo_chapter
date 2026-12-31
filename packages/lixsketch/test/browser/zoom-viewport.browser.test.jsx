import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { page, userEvent } from '@vitest/browser/context'
import { cleanup, render } from 'vitest-browser-react'
import '@/app/globals.css'

import AppSVGCanvas from '@/components/canvas/SVGCanvas.jsx'
import AppFooter from '@/components/footer/Footer.jsx'
import SplitLayout from '@/components/docs/SplitLayout.jsx'
import useAppSketchStore, { TOOLS as APP_TOOLS } from '@/store/useSketchStore.js'
import useAppUIStore from '@/store/useUIStore.js'

import PackageSVGCanvas from '../../src/react/components/canvas/SVGCanvas.jsx'
import PackageFooter from '../../src/react/components/Footer.jsx'
import usePkgSketchStore, { TOOLS as PKG_TOOLS } from '../../src/react/store/useSketchStore.js'

async function waitForEngineReady() {
  for (let i = 0; i < 100; i++) {
    if (window.__sceneSerializer && window.__sketchEngine && window.__sketchInteractionReady) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('SketchEngine did not initialize in time')
}

function resetAll() {
  useAppSketchStore.setState({
    activeTool: APP_TOOLS.SELECT,
    zoom: 1,
    layoutMode: 'canvas',
    viewMode: false,
    zenMode: false,
    gridEnabled: false,
    rulersEnabled: false,
  })
  useAppUIStore.setState({ resolvedTheme: 'dark' })
  usePkgSketchStore.setState({
    activeTool: PKG_TOOLS.SELECT,
    zoom: 1,
    viewMode: false,
    zenMode: false,
    gridEnabled: false,
    rulersEnabled: false,
  })
  window.shapes = []
  window.currentShape = null
  window.currentViewBox = undefined
  window.currentZoom = 1
  delete window.__sceneSerializer
  delete window.__sketchEngine
  delete window.__sketchStoreApi
}

function appendTestCircle(svg, diameter = 300) {
  const r = diameter / 2
  const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
  circle.setAttribute('data-testid', 'test-circle')
  circle.setAttribute('cx', '300')
  circle.setAttribute('cy', '300')
  circle.setAttribute('r', String(r))
  svg.appendChild(circle)
  return circle
}

function readScaleAndCircle(svg, circle) {
  const vb = svg.viewBox.baseVal
  const svgRect = svg.getBoundingClientRect()
  const circleRect = circle.getBoundingClientRect()
  return {
    svgWidth: svgRect.width,
    svgHeight: svgRect.height,
    vbWidth: vb.width,
    vbHeight: vb.height,
    scaleX: svgRect.width / vb.width,
    scaleY: svgRect.height / vb.height,
    circleWidth: circleRect.width,
    circleHeight: circleRect.height,
  }
}

describe('Zoom restoration (#453) and Split-view aspect ratio (#454)', () => {
  beforeEach(() => {
    resetAll()
  })

  afterEach(() => {
    cleanup()
    resetAll()
  })

  it('syncs Footer zoom display when loading a zoomed scene and keeps local zoom when preserveViewport is true (#453)', async () => {
    function AppHarness() {
      return (
        <div style={{ position: 'fixed', inset: 0 }}>
          <AppSVGCanvas />
          <AppFooter />
        </div>
      )
    }

    await render(<AppHarness />)
    await waitForEngineReady()

    const resetBtn = page.getByRole('button', { name: 'Reset zoom' })
    await expect.element(resetBtn).toHaveTextContent('100%')

    window.__sceneSerializer.load({
      format: 'lixsketch',
      version: 1,
      name: 'Zoomed restore',
      viewport: { x: 10, y: 20, width: 640, height: 360 },
      zoom: 1.5,
      shapes: [],
    })

    await expect.element(resetBtn).toHaveTextContent('150%')
    expect(window.currentZoom).toBe(1.5)
    expect(useAppSketchStore.getState().zoom).toBe(1.5)

    // Peer update with preserveViewport: true must not alter the local user's zoom or Footer label.
    window.__sceneSerializer.load({
      format: 'lixsketch',
      version: 1,
      name: 'Peer update',
      viewport: { x: 0, y: 0, width: 400, height: 250 },
      zoom: 2.5,
      shapes: [],
    }, { preserveViewport: true })

    await expect.element(resetBtn).toHaveTextContent('150%')
    expect(window.currentZoom).toBe(1.5)
    expect(useAppSketchStore.getState().zoom).toBe(1.5)
  })

  it('keeps circle 1:1 (~363x363 at 1.21x zoom) in full-screen and app Split view (#454)', async () => {
    function AppSplitHarness() {
      return (
        <div style={{ position: 'fixed', inset: 0 }}>
          <SplitLayout
            canvas={(
              <>
                <AppSVGCanvas />
                <AppFooter />
              </>
            )}
            docs={<div data-testid="docs-pane" />}
          />
        </div>
      )
    }

    await render(<AppSplitHarness />)
    await waitForEngineReady()

    const svg = document.getElementById('freehand-canvas')
    const circle = appendTestCircle(svg, 300)
    const zoomInBtn = page.getByRole('button', { name: 'Zoom in' })

    // 1. Full-screen canvas mode: two zoom-in steps -> 1.21x
    await userEvent.click(zoomInBtn)
    await userEvent.click(zoomInBtn)
    expect(window.currentZoom).toBeCloseTo(1.21, 5)
    const fullMetrics = readScaleAndCircle(svg, circle)
    expect(fullMetrics.svgWidth).toBeCloseTo(window.innerWidth, 1)
    expect(fullMetrics.svgHeight).toBeCloseTo(window.innerHeight, 1)
    expect(fullMetrics.scaleX).toBeCloseTo(1.21, 2)
    expect(fullMetrics.scaleY).toBeCloseTo(1.21, 2)
    expect(fullMetrics.circleWidth).toBeCloseTo(363, 0)
    expect(fullMetrics.circleHeight).toBeCloseTo(363, 0)

    // 2. Switch to Split view (height drops by 48px for 3rem header paddingTop) and zoom again
    await userEvent.click(page.getByRole('button', { name: 'Reset zoom' }))
    useAppSketchStore.setState({ layoutMode: 'split' })
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))

    await userEvent.click(zoomInBtn)
    await userEvent.click(zoomInBtn)
    expect(window.currentZoom).toBeCloseTo(1.21, 5)
    const splitMetrics = readScaleAndCircle(svg, circle)
    expect(splitMetrics.svgWidth).toBeCloseTo(window.innerWidth, 1)
    expect(splitMetrics.svgHeight).toBeCloseTo(window.innerHeight - 48, 1)
    expect(splitMetrics.scaleX).toBeCloseTo(1.21, 2)
    expect(splitMetrics.scaleY).toBeCloseTo(1.21, 2)
    expect(splitMetrics.circleWidth).toBeCloseTo(363, 0)
    expect(splitMetrics.circleHeight).toBeCloseTo(363, 0)
    expect(splitMetrics.circleWidth / splitMetrics.circleHeight).toBeCloseTo(1, 3)
  })

  it('keeps circle 1:1 (~363x363 at 1.21x zoom) inside a narrower embedded package container (#454)', async () => {
    function EmbeddedPackageHarness() {
      return (
        <div
          style={{
            position: 'relative',
            width: '520px',
            height: '420px',
            overflow: 'hidden',
          }}
        >
          <PackageSVGCanvas />
          <PackageFooter />
        </div>
      )
    }

    await render(<EmbeddedPackageHarness />)
    await waitForEngineReady()

    const svg = document.getElementById('freehand-canvas')
    const circle = appendTestCircle(svg, 300)
    const zoomInBtn = document.querySelector('button[title="Zoom In (Ctrl++)"]')
    expect(zoomInBtn).toBeTruthy()

    await userEvent.click(zoomInBtn)
    await userEvent.click(zoomInBtn)

    expect(window.currentZoom).toBeCloseTo(1.21, 5)
    const embeddedMetrics = readScaleAndCircle(svg, circle)
    expect(embeddedMetrics.svgWidth).toBeCloseTo(520, 1)
    expect(embeddedMetrics.svgHeight).toBeCloseTo(420, 1)
    expect(embeddedMetrics.scaleX).toBeCloseTo(1.21, 2)
    expect(embeddedMetrics.scaleY).toBeCloseTo(1.21, 2)
    expect(embeddedMetrics.circleWidth).toBeCloseTo(363, 0)
    expect(embeddedMetrics.circleHeight).toBeCloseTo(363, 0)
    expect(embeddedMetrics.circleWidth / embeddedMetrics.circleHeight).toBeCloseTo(1, 3)
  })
})
