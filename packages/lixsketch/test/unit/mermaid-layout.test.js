import { describe, expect, it } from 'vitest'

import { layeredLayout, normalizeDirection } from '../../src/core/MermaidLayout.js'

const node = (id, cluster) => ({ id, width: 36, height: 20, cluster })
const edge = (from, to) => ({ from, to })

describe('normalizeDirection', () => {
    it.each(['td', 'TD', 'sideways', undefined])('normalizes %s to TB', direction => {
        expect(normalizeDirection(direction)).toBe('TB')
    })
})

describe('layeredLayout', () => {
    it.each([
        ['TB', 'y', 'height', 'a', 'b'],
        ['BT', 'y', 'height', 'b', 'a'],
        ['LR', 'x', 'width', 'a', 'b'],
        ['RL', 'x', 'width', 'b', 'a'],
    ])('places an edge along the %s direction', (direction, axis, size, first, second) => {
        const { nodes } = layeredLayout({ direction, nodes: [node('a'), node('b')], edges: [edge('a', 'b')] })
        const start = nodes.get(first)
        expect(start[axis] + start[size]).toBeLessThanOrEqual(nodes.get(second)[axis])
    })

    it('honours a minimum edge length of two ranks', () => {
        const { nodes } = layeredLayout({
            nodes: [node('a'), node('b')],
            edges: [{ from: 'a', to: 'b', minlen: 2 }],
        })
        expect(nodes.get('b').rank - nodes.get('a').rank).toBe(2)
    })

    it('places every node in a cycle even when one has a self-loop', () => {
        const { nodes } = layeredLayout({
            nodes: [node('a'), node('b')],
            edges: [edge('a', 'b'), edge('b', 'a'), edge('a', 'a')],
        })
        expect([...nodes.keys()].sort()).toEqual(['a', 'b'])
        for (const { x, y } of nodes.values()) {
            expect(Number.isFinite(x)).toBe(true)
            expect(Number.isFinite(y)).toBe(true)
        }
    })

    it('ignores edges with unknown sources or targets', () => {
        const graph = { nodes: [node('a'), node('b')], edges: [edge('a', 'b')] }
        const result = layeredLayout({ ...graph, edges: [...graph.edges, edge('absent', 'a'), edge('b', 'absent')] })
        expect(result).toEqual(layeredLayout(graph))
    })

    it('leaves at least nodeSep between boxes in the same rank', () => {
        const nodeSep = 87
        const { nodes } = layeredLayout({ nodes: [node('a'), { id: 'b', width: 58, height: 24 }] }, { nodeSep })
        const [left, right] = [...nodes.values()].sort((a, b) => a.x - b.x)
        expect(left.rank).toBe(right.rank)
        expect(right.x - (left.x + left.width)).toBeGreaterThanOrEqual(nodeSep)
    })

    it('encloses member nodes and nested clusters and normalizes the whole drawing', () => {
        const { nodes, clusters, width, height } = layeredLayout({
            nodes: [node('a', 'outer'), node('b', 'inner'), node('c', 'inner'), node('d')],
            edges: [edge('a', 'b'), edge('b', 'c'), edge('c', 'd')],
            clusters: [{ id: 'outer' }, { id: 'inner', parent: 'outer' }],
        })
        const inner = clusters.get('inner')
        const outer = clusters.get('outer')
        for (const [box, member] of [[outer, nodes.get('a')], [inner, nodes.get('b')], [inner, nodes.get('c')], [outer, inner]]) {
            expect(box.x).toBeLessThanOrEqual(member.x)
            expect(box.y).toBeLessThanOrEqual(member.y)
            expect(box.x + box.width).toBeGreaterThanOrEqual(member.x + member.width)
            expect(box.y + box.height).toBeGreaterThanOrEqual(member.y + member.height)
        }

        const boxes = [...nodes.values(), ...clusters.values()]
        expect(Math.min(...boxes.map(box => box.x))).toBe(0)
        expect(Math.min(...boxes.map(box => box.y))).toBe(0)
        expect(width).toBe(Math.max(...boxes.map(box => box.x + box.width)))
        expect(height).toBe(Math.max(...boxes.map(box => box.y + box.height)))
    })
})
