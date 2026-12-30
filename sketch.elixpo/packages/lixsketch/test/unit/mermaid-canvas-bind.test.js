import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { beginDiagram } from '../../src/core/MermaidCanvas.js'

// Stand-in for AIRenderer.autoAttach → Arrow.attachToShape(), which moves the
// endpoint and, for curved arrows, re-initializes the control points.
function resettingAutoAttach(arrow, shape, isStart, point) {
    if (isStart) arrow.startPoint = point; else arrow.endPoint = point;
    if (arrow.arrowCurved === 'curved') {
        arrow.controlPoint1 = { x: 0, y: 0 }
        arrow.controlPoint2 = { x: 0, y: 0 }
    }
    arrow.attached = (arrow.attached || 0) + 1
}

function arrow(fields) {
    return { shapeName: 'arrow', draw: vi.fn(), ...fields }
}

describe('beginDiagram().bind', () => {
    beforeEach(() => {
        globalThis.window = {
            shapes: [],
            currentViewBox: { x: 0, y: 0, width: 1000, height: 800 },
            Frame: class { addShapeToFrame() {} },
            __autoAttach: vi.fn(resettingAutoAttach),
        }
    })
    afterEach(() => { delete globalThis.window })

    it('keeps a routed curve when binding re-initializes control points', () => {
        const placement = beginDiagram({ width: 400, height: 300, title: 'T', diagramType: 'mermaid-flowchart' })
        const c1 = { x: 40, y: 120 }
        const c2 = { x: 160, y: 120 }
        const a = arrow({ arrowCurved: 'curved', controlPoint1: { ...c1 }, controlPoint2: { ...c2 } })
        placement.bind(a, {}, true, { x: 10, y: 10 })
        placement.bind(a, {}, false, { x: 200, y: 10 })
        expect(a.attached).toBe(2)
        expect(a.controlPoint1).toEqual(c1)
        expect(a.controlPoint2).toEqual(c2)
        expect(a.draw).toHaveBeenCalledTimes(2)
    })

    it('leaves straight arrows to autoAttach alone', () => {
        const placement = beginDiagram({ width: 400, height: 300, title: 'T', diagramType: 'mermaid-flowchart' })
        const a = arrow({ arrowCurved: 'straight' })
        placement.bind(a, {}, true, { x: 10, y: 10 })
        expect(a.attached).toBe(1)
        expect(a.controlPoint1).toBeUndefined()
        expect(a.draw).not.toHaveBeenCalled()
    })

    it('ignores non-arrows and missing autoAttach', () => {
        const placement = beginDiagram({ width: 400, height: 300, title: 'T', diagramType: 'mermaid-flowchart' })
        placement.bind({ shapeName: 'line' }, {}, true, { x: 0, y: 0 })
        expect(window.__autoAttach).not.toHaveBeenCalled()
        delete window.__autoAttach
        expect(() => placement.bind(arrow({ arrowCurved: 'curved' }), {}, true, { x: 0, y: 0 })).not.toThrow()
    })
})
