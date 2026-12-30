import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    applyClassGeometry,
    applyERGeometry,
    applyFlowchartGeometry,
    extractMermaidGeometry,
    layoutWithMermaid,
    supportsMermaidLayout,
} from '../../src/core/MermaidNativeLayout.js'
import { routeCurve } from '../../src/core/MermaidCanvas.js'
import { parseMermaidFlowchart } from '../../src/core/MermaidFlowchartParser.js'
import { layoutClassDiagram, parseClassDiagram } from '../../src/core/MermaidClassDiagram.js'
import { parseERDiagram, renderEROnCanvas, renderERPreviewSVG } from '../../src/core/MermaidStructuredRenderer.js'

const box = (x, y, width, height) => ({ x, y, width, height })

function geometry({ nodes = {}, clusters = {}, edges = {}, notes = {}, width = 400, height = 300 } = {}) {
    return {
        width, height,
        nodes: new Map(Object.entries(nodes)),
        notes: new Map(Object.entries(notes)),
        clusters: new Map(Object.entries(clusters)),
        edges: new Map(Object.entries(edges)),
    }
}

describe('applyFlowchartGeometry', () => {
    const diagram = parseMermaidFlowchart(`flowchart TD
  A --> B
  A --> B
  B --> B
  subgraph S [Group]
    B
  end`)

    it('replaces node boxes, subgraph boxes and size with Mermaid geometry', () => {
        const g = geometry({
            nodes: { A: box(10, 20, 80, 54), B: box(30, 140, 90, 54) },
            clusters: { S: box(8, 120, 150, 100) },
            width: 300, height: 260,
        })
        const out = applyFlowchartGeometry(diagram, g)
        expect(out.layout).toBe('mermaid')
        expect(out.nodes.find(n => n.id === 'A')).toMatchObject({ x: 10, y: 20, width: 80, height: 54 })
        expect(out.nodes.find(n => n.id === 'B')).toMatchObject({ x: 30, y: 140, width: 90, height: 54 })
        expect(out.subgraphs.find(s => s.id === 'S')).toMatchObject({ x: 8, y: 120, width: 150, height: 100 })
        expect(out).toMatchObject({ width: 300, height: 260 })
        // Semantics stay with our parser.
        expect(out.nodes.map(n => n.label)).toEqual(diagram.nodes.map(n => n.label))
        expect(out.edges.map(e => [e.from, e.to, e.endHead])).toEqual(diagram.edges.map(e => [e.from, e.to, e.endHead]))
        // Input is not mutated.
        expect(diagram.layout).toBeUndefined()
    })

    it('matches repeated pairs by occurrence and joins self-loop segments', () => {
        const p = (x, y) => ({ x, y })
        const g = geometry({
            nodes: { A: box(0, 0, 50, 50), B: box(0, 100, 50, 50) },
            edges: {
                L_A_B_0: [p(25, 50), p(20, 75), p(25, 100)],
                L_A_B_1: [p(30, 50), p(40, 75), p(30, 100)],
                'B-cyclic-special-1': [p(50, 110), p(70, 110)],
                'B-cyclic-special-mid': [p(70, 110), p(70, 140)],
                'B-cyclic-special-2': [p(70, 140), p(50, 140)],
            },
        })
        const out = applyFlowchartGeometry(diagram, g)
        expect(out.edges[0].points).toEqual(g.edges.get('L_A_B_0'))
        expect(out.edges[1].points).toEqual(g.edges.get('L_A_B_1'))
        expect(out.edges[2].points).toEqual([p(50, 110), p(70, 110), p(70, 140), p(50, 140)])
    })

    it('keeps the built-in layout unless every node has a Mermaid box', () => {
        const g = geometry({ nodes: { A: box(0, 0, 50, 50) } })
        expect(applyFlowchartGeometry(diagram, g)).toBe(diagram)
        expect(applyFlowchartGeometry(diagram, null)).toBe(diagram)
    })
})

describe('applyClassGeometry + layoutClassDiagram', () => {
    const { diagram } = parseClassDiagram(`classDiagram
  Animal <|-- Duck
  Animal : +int age
  Animal : +mate()
  class Duck{ +swim() }`)

    it('uses Mermaid boxes and keeps header/attribute/method proportions', () => {
        const g = geometry({
            nodes: { Animal: box(8, 8, 108, 144), Duck: box(12, 202, 100, 126) },
            edges: { id_Animal_Duck_1: [{ x: 62, y: 152 }, { x: 62, y: 177 }, { x: 62, y: 202 }] },
            width: 124, height: 336,
        })
        const L = layoutClassDiagram(applyClassGeometry(diagram, g))
        const animal = L.classes.find(c => c.id === 'Animal')
        expect(animal).toMatchObject({ x: 8, y: 8, width: 108, height: 144 })
        expect(animal.headerH + animal.attrsH + animal.methodsH).toBeCloseTo(144)
        expect(L).toMatchObject({ width: 124, height: 336 })
        const rel = L.relations[0]
        // Route follows the relation's from→to orientation.
        expect(rel.route[0]).toEqual(rel.from === 'Animal' ? { x: 62, y: 152 } : { x: 62, y: 202 })
    })

    it('drops a route whose ends do not belong to the relation', () => {
        const g = geometry({
            nodes: { Animal: box(0, 0, 10, 10), Duck: box(0, 50, 10, 10) },
            edges: { id_Other_Thing_1: [{ x: 0, y: 0 }, { x: 1, y: 1 }] },
        })
        expect(layoutClassDiagram(applyClassGeometry(diagram, g)).relations[0].route).toBeNull()
    })
})

describe('applyERGeometry', () => {
    const p = (x, y) => ({ x, y })
    const diagram = parseERDiagram(`erDiagram
  CUSTOMER ||--o{ ORDER-ITEM : places
  CUSTOMER ||--o{ ORDER-ITEM : amends
  ORDER-ITEM }|..|{ LINE_DETAIL : contains
  CUSTOMER {
    string name
    string email UK
  }
  ORDER-ITEM {
    int id PK
  }
  LINE_DETAIL {
    int qty
  }`)

    it('attaches Mermaid entity boxes and matches relationship routes by entity names', () => {
        const g = geometry({
            nodes: {
                CUSTOMER: box(20, 16, 180, 110),
                'ORDER-ITEM': box(20, 210, 160, 80),
                LINE_DETAIL: box(260, 210, 150, 80),
            },
            edges: {
                // Intentionally out of order and mixing hyphen/underscore entity names.
                'id_entity-LINE_DETAIL-2_entity-ORDER-ITEM-1_2': [p(260, 250), p(220, 230), p(180, 250)],
                'id_entity-CUSTOMER-0_entity-ORDER-ITEM-1_1': [p(130, 126), p(145, 168), p(130, 210)],
                'id_entity-CUSTOMER-0_entity-ORDER-ITEM-1_0': [p(90, 126), p(75, 168), p(90, 210)],
                'id_entity-OTHER-0_entity-MISSING-1_3': [p(0, 0), p(10, 10)],
            },
            width: 430,
            height: 310,
        })

        const out = applyERGeometry(diagram, g)
        expect(supportsMermaidLayout('er')).toBe(true)
        expect(out.mermaidGeometry.entities.get('CUSTOMER')).toEqual(box(20, 16, 180, 110))
        expect(out.mermaidGeometry.entities.get('ORDER-ITEM')).toEqual(box(20, 210, 160, 80))
        expect(out.mermaidGeometry.entities.get('LINE_DETAIL')).toEqual(box(260, 210, 150, 80))
        expect(out.mermaidGeometry).toMatchObject({ width: 430, height: 310 })
        // Repeated pair consumed in counter order (_0 then _1); reversed pair flipped to match from -> to.
        expect(out.mermaidGeometry.relationshipRoutes[0]).toEqual([p(90, 126), p(75, 168), p(90, 210)])
        expect(out.mermaidGeometry.relationshipRoutes[1]).toEqual([p(130, 126), p(145, 168), p(130, 210)])
        expect(out.mermaidGeometry.relationshipRoutes[2]).toEqual([p(180, 250), p(220, 230), p(260, 250)])
        // Input diagram is not mutated.
        expect(diagram.mermaidGeometry).toBeUndefined()
    })

    it('drops unmatched routes without stealing exact matches and falls back when entities are missing', () => {
        const pairDiagram = parseERDiagram(`erDiagram
  A ||--o{ B : first
  B ||--o{ A : second`)
        const g = geometry({
            nodes: { A: box(0, 0, 100, 60), B: box(0, 140, 100, 60) },
            edges: { 'id_entity-B-1_entity-A-0_0': [p(50, 140), p(50, 60)] },
        })
        const out = applyERGeometry(pairDiagram, g)
        expect(out.mermaidGeometry.relationshipRoutes[0]).toBeNull()
        expect(out.mermaidGeometry.relationshipRoutes[1]).toEqual([p(50, 140), p(50, 60)])

        expect(applyERGeometry(pairDiagram, geometry({ nodes: { A: box(0, 0, 100, 60) } }))).toBe(pairDiagram)
        expect(applyERGeometry(pairDiagram, null)).toBe(pairDiagram)
    })

    describe('with renderERPreviewSVG and renderEROnCanvas', () => {
        let created
        beforeEach(() => {
            created = []
            class Base { constructor(kind, args) { Object.assign(this, args); this.kind = kind; created.push(this) } }
            globalThis.window = {
                svg: {}, shapes: [], currentViewBox: { x: 0, y: 0, width: 1000, height: 800 },
                Frame: class extends Base { constructor(x, y, w, h, o) { super('frame', { x, y, w, h, o, children: [] }) } addShapeToFrame(s) { this.children.push(s) } },
                Rectangle: class extends Base { constructor(x, y, w, h, options) { super('rect', { x, y, width: w, height: h, options }); this.shapeName = 'rectangle' } },
                Arrow: class extends Base { constructor(a, b, options) { super('arrow', { startPoint: a, endPoint: b, arrowCurved: options.arrowCurved || 'straight', controlPoint1: options.controlPoint1 || null, controlPoint2: options.controlPoint2 || null, options }); this.shapeName = 'arrow' } },
                TextShape: class extends Base { constructor() { super('text', {}) } },
                __autoAttach: (arrow, shape, isStart) => {
                    arrow[isStart ? 'boundStart' : 'boundEnd'] = shape
                    if (arrow.arrowCurved === 'curved') {
                        arrow.controlPoint1 = { x: 999, y: 999 }
                        arrow.controlPoint2 = { x: 999, y: 999 }
                    }
                },
            }
        })
        afterEach(() => { delete globalThis.window })

        it('uses Mermaid boxes and curved/straight routeCurve paths, falling back to grid layout otherwise', () => {
            const g = geometry({
                nodes: {
                    CUSTOMER: box(10, 20, 160, 104),
                    'ORDER-ITEM': box(250, 20, 150, 74),
                    LINE_DETAIL: box(10, 220, 150, 74),
                },
                edges: {
                    'id_entity-CUSTOMER-0_entity-ORDER-ITEM-1_0': [p(170, 72), p(210, 72)],
                    'id_entity-CUSTOMER-0_entity-ORDER-ITEM-1_1': [p(170, 90), p(210, 120), p(250, 90)],
                    'id_entity-ORDER-ITEM-1_entity-LINE_DETAIL-2_2': [p(325, 94), p(280, 180), p(190, 220), p(160, 257)],
                },
                width: 420,
                height: 310,
            })
            const laidOut = applyERGeometry(diagram, g)

            // Preview uses Mermaid curve paths when mermaidGeometry is attached and falls back cleanly.
            const previewMermaidSvg = renderERPreviewSVG(laidOut)
            expect(previewMermaidSvg).toContain('<path d="M 170 72 L 210 72"')
            expect(previewMermaidSvg).toContain('<path d="M 170 90 C')
            const previewFallbackSvg = renderERPreviewSVG(diagram)
            expect(previewFallbackSvg).not.toContain('M 170 72 L 210 72')
            expect(previewFallbackSvg).toContain('<line ')

            // Canvas places entity boxes proportionally and routes arrows with preserved control points.
            expect(renderEROnCanvas(laidOut)).toBe(true)
            const rects = created.filter(c => c.kind === 'rect')
            const arrows = created.filter(c => c.kind === 'arrow')
            expect(arrows).toHaveLength(3)
            // Straight route
            expect(arrows[0].arrowCurved).toBe('straight')
            expect(arrows[0].options.startArrowhead).toBe('crowfoot_one')
            expect(arrows[0].options.endArrowhead).toBe('crowfoot_zero_or_many')
            // Quadratic bend -> cubic equivalents, kept intact after __autoAttach
            expect(arrows[1].arrowCurved).toBe('curved')
            expect(arrows[1].controlPoint1).not.toEqual({ x: 999, y: 999 })
            // Cubic multi-point route
            expect(arrows[2].arrowCurved).toBe('curved')
            expect(arrows[2].endPoint.x - arrows[2].startPoint.x).toBeCloseTo(160 - 325)
            expect(arrows[2].endPoint.y - arrows[2].startPoint.y).toBeCloseTo(257 - 94)
            // CUSTOMER outline matches Mermaid's 160x104 size and rows tile to 104 height.
            const customerOutline = rects[0]
            expect(customerOutline).toMatchObject({ width: 160, height: 104 })
            expect(rects[1].height + rects[2].height + rects[3].height).toBeCloseTo(104)

            // Built-in fallback still renders when mermaidGeometry is omitted.
            created.length = 0
            expect(renderEROnCanvas(diagram)).toBe(true)
            expect(created.filter(c => c.kind === 'arrow')).toHaveLength(3)
        })
    })
})

describe('routeCurve', () => {
    const p = (x, y) => ({ x, y })
    it('is straight when inner points sit on the chord', () => {
        expect(routeCurve([p(0, 0), p(50, 0.5), p(100, 0)])).toMatchObject({ kind: 'straight', start: p(0, 0), end: p(100, 0) })
        expect(routeCurve([p(0, 0), p(10, 10)]).kind).toBe('straight')
        expect(routeCurve([p(0, 0)])).toBeNull()
    })
    it('makes a quadratic (with cubic equivalents) for one bend', () => {
        const c = routeCurve([p(0, 0), p(50, 50), p(100, 0)])
        expect(c.kind).toBe('quad')
        expect(c.control).toEqual(p(50, 50))
        expect(c.c1.x).toBeCloseTo(100 / 3)
        expect(c.c1.y).toBeCloseTo(100 / 3)
    })
    it('makes a cubic through the inner points for longer routes', () => {
        const c = routeCurve([p(0, 0), p(0, 50), p(100, 50), p(100, 100)])
        expect(c).toMatchObject({ kind: 'cubic', c1: p(0, 50), c2: p(100, 50) })
        expect(c.control).toEqual(p(50, 50))
    })
})

describe('extractMermaidGeometry', () => {
    function el(attrs = {}, { bbox, children = [] } = {}) {
        return {
            ...attrs,
            getAttribute: (k) => (k in attrs ? attrs[k] : null),
            getBBox: bbox ? () => bbox : undefined,
            querySelector: (sel) => children.find(c => sel.includes(c.tag)) || null,
        }
    }
    it('reads nodes, notes, clusters and edge routes from a rendered SVG', () => {
        const points = [{ x: 1, y: 2 }, { x: 3, y: 4 }]
        const encoded = Buffer.from(JSON.stringify(points)).toString('base64')
        const nodes = [
            el({ id: 'r-flowchart-user_db-0', transform: 'translate(100, 50)' }, { bbox: { x: -40, y: -20, width: 80, height: 40 } }),
            el({ id: 'r-classId-Duck-1', transform: 'translate(10,20)' }, { bbox: { x: -5, y: -5, width: 10, height: 10 } }),
            el({ id: 'r-entity-CUSTOMER-0', transform: 'translate(200, 80)' }, { bbox: { x: -50, y: -30, width: 100, height: 60 } }),
            el({ id: 'r-note0', transform: 'translate(0,0)' }, { bbox: { x: 0, y: 0, width: 20, height: 10 } }),
            el({ id: 'r-flowchart-empty-2', transform: 'translate(0,0)' }, { bbox: { x: 0, y: 0, width: 0, height: 0 } }),
        ]
        const clusters = [el({ id: 'r-S2' }, { children: [{ tag: 'rect', getAttribute: (k) => ({ x: '8', y: '9', width: '100', height: '50' })[k] }] })]
        const paths = [
            el({ 'data-id': 'L_user_db_api_0', 'data-points': encoded }),
            el({ 'data-id': 'id_entity-CUSTOMER-0_entity-ORDER-1_0', 'data-points': encoded }),
            el({ id: 'r-edgeNote0', 'data-points': encoded }),
        ]
        const svg = {
            getAttribute: (k) => (k === 'viewBox' ? '0 0 320 200' : null),
            querySelectorAll: (sel) => (sel === 'g.node' ? nodes : sel === 'g.cluster' ? clusters : paths),
        }
        const g = extractMermaidGeometry(svg, 'r')
        expect(g).toMatchObject({ width: 320, height: 200 })
        expect(g.nodes.get('user_db')).toEqual(box(60, 30, 80, 40))
        expect(g.nodes.get('Duck')).toEqual(box(5, 15, 10, 10))
        expect(g.nodes.get('CUSTOMER')).toEqual(box(150, 50, 100, 60))
        expect(g.nodes.has('empty')).toBe(false)
        expect(g.notes.get('__note_0')).toEqual(box(0, 0, 20, 10))
        expect(g.clusters.get('S2')).toEqual(box(8, 9, 100, 50))
        expect(g.edges.get('L_user_db_api_0')).toEqual(points)
        expect(g.edges.get('id_entity-CUSTOMER-0_entity-ORDER-1_0')).toEqual(points)
        expect(g.edges.get('edgeNote0')).toEqual(points)
    })
})

describe('layoutWithMermaid', () => {
    it('returns the diagram unchanged without a DOM or a usable mermaid', async () => {
        const diagram = parseMermaidFlowchart('flowchart TD\n A --> B')
        expect(await layoutWithMermaid('flowchart TD\n A --> B', 'flowchart', diagram, null)).toBe(diagram)
        const restore = vi.fn()
        expect(await layoutWithMermaid('pie\n "a": 1', 'pie', diagram, { render() {}, initialize() {} }, restore)).toBe(diagram)
    })
})
