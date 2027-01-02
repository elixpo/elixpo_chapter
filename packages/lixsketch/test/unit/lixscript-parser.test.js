import { describe, expect, it } from 'vitest'

import {
  parseLixScript,
  resolveShapeRefs,
} from '../../src/core/LixScriptParser.js'

describe('LixScriptParser', () => {
  it('parses variables, geometry, and inline properties', () => {
    const result = parseLixScript(`
      $left = 20
      rect card at $left, 30 size 120x60 { fill: "#8b6de0"; rounded: true }
    `)

    expect(result.errors).toEqual([])
    expect(result.variables).toEqual({ left: '20' })
    expect(result.shapes[0]).toMatchObject({
      type: 'rect',
      id: 'card',
      x: 20,
      y: 30,
      width: 120,
      height: 60,
      props: { fill: '#8b6de0', rounded: true },
    })
  })

  it('parses shape-reference connections', () => {
    const result = parseLixScript(`
      rect source at 10, 20 size 100x50
      rect target at 220, 20 size 100x50
      arrow link from source.right to target.left
    `)

    expect(result.errors).toEqual([])
    expect(result.shapes[2]).toMatchObject({
      type: 'arrow',
      id: 'link',
      from: { ref: 'source', side: 'right', offset: 0 },
      to: { ref: 'target', side: 'left', offset: 0 },
    })
  })

  it('resolves deferred positions from earlier shapes', () => {
    const result = parseLixScript(`
      rect first at 10, 20 size 100x50
      rect second at first.right + 25, first.bottom + 10 size 80x40
    `)

    resolveShapeRefs(result.shapes)
    expect(result.shapes[1]).toMatchObject({ x: 135, y: 80 })
  })

  it('returns an empty program for whitespace and comments', () => {
    const result = parseLixScript('  \n // comment only\n\t')

    expect(result).toEqual({ variables: {}, shapes: [], errors: [] })
  })

  it('keeps // in links and the shapes that follow', () => {
    const result = parseLixScript(`
      image logo at 10, 20 size 80x40 { src: "https://example.com/logo.png" } // brand
      image icon at 10, 80 size 80x40 { src: https://example.com/icon.png }
      rect card at 10, 140 size 80x40
    `)

    expect(result.errors).toEqual([])
    expect(result.shapes.map((shape) => shape.id)).toEqual(['logo', 'icon', 'card'])
    expect(result.shapes[0].props.src).toBe('https://example.com/logo.png')
    expect(result.shapes[1].props.src).toBe('https://example.com/icon.png')
  })

  it('still strips comments after text with apostrophes', () => {
    const result = parseLixScript(`
      text note at 10, 20 {
        content: don't stop // it's a comment
      }
    `)

    expect(result.shapes[0].props.content).toBe("don't stop")
  })

  it('reports unsupported syntax without throwing', () => {
    expect(() => parseLixScript('paint the canvas')).not.toThrow()
    expect(parseLixScript('paint the canvas').errors).toEqual([
      { line: 1, message: 'Unrecognized syntax: paint the canvas' },
    ])
  })

  it.each([null, undefined, 42, {}])('reports non-string source: %s', (source) => {
    const result = parseLixScript(source)

    expect(result.shapes).toEqual([])
    expect(result.errors).toEqual([
      { line: 0, message: 'LixScript source must be a string' },
    ])
  })

  it('preserves unicode property values', () => {
    const result = parseLixScript('text greeting at 10, 20 size 180x40 { text: "こんにちは 🌿" }')

    expect(result.errors).toEqual([])
    expect(result.shapes[0].props.text).toBe('こんにちは 🌿')
  })

  it('keeps commas and semicolons inside quotes and parentheses in inline blocks', () => {
    const result = parseLixScript(`
      rect card at 10, 20 size 120x60 { label: "Hello, world", fill: rgba(255, 0, 0, 0.5); stroke: '#000' }
      text note at 10, 90 { content: 'A; B, C' }
    `)

    expect(result.errors).toEqual([])
    expect(result.shapes[0].props).toEqual({
      label: 'Hello, world',
      fill: 'rgba(255, 0, 0, 0.5)',
      stroke: '#000',
    })
    expect(result.shapes[1].props.content).toBe('A; B, C')
  })

  it('leaves unknown $ variables unchanged while resolving known ones', () => {
    const result = parseLixScript(`
      $accent = #ff0000
      rect inlineCard at 10, 20 size 120x60 { label: "Costs $5 only", stroke: $accent }
      rect multiCard at 10, 100 size 120x60 {
        label: "Costs $5 and $missing"
        fill: $accent
      }
    `)

    expect(result.errors).toEqual([])
    expect(result.shapes[0].props).toEqual({
      label: 'Costs $5 only',
      stroke: '#ff0000',
    })
    expect(result.shapes[1].props).toEqual({
      label: 'Costs $5 and $missing',
      fill: '#ff0000',
    })
  })

  it('keeps apostrophes in unquoted inline values without breaking following properties', () => {
    const result = parseLixScript(
      "text note at 10, 20 { content: don't stop; fill: rgba(0, 0, 0, 0.8) }",
    )

    expect(result.errors).toEqual([])
    expect(result.shapes[0].props).toEqual({
      content: "don't stop",
      fill: 'rgba(0, 0, 0, 0.8)',
    })
  })

  it('parses a long program in one pass', () => {
    const source = Array.from(
      { length: 2_000 },
      (_, index) => `rect node${index} at ${index}, ${index + 1} size 10x10`,
    ).join('\n')

    const result = parseLixScript(source)
    expect(result.errors).toEqual([])
    expect(result.shapes).toHaveLength(2_000)
    expect(result.shapes.at(-1)).toMatchObject({ id: 'node1999', x: 1999, y: 2000 })
  })

  it('parses negative coordinates in lines and arrows', () => {
    const result = parseLixScript(`
      line l from -50, 100 to 200, -100
      arrow a from -10.5, -20.5 to 30, 40
    `)

    expect(result.errors).toEqual([])
    expect(result.shapes[0]).toMatchObject({
      from: { x: -50, y: 100 },
      to: { x: 200, y: -100 },
    })
    expect(result.shapes[1]).toMatchObject({
      from: { x: -10.5, y: -20.5 },
      to: { x: 30, y: 40 },
    })
  })

  it('resolves variable coordinates and arithmetic in lines, arrows, and rects', () => {
    const result = parseLixScript(`
      $x = 300
      $y = 40
      line l from $x, $y to $x + 200, $y
      rect a at 10 * 5, 100 / 4 size (10+20)*2x50
    `)

    expect(result.errors).toEqual([])
    expect(result.shapes[0]).toMatchObject({
      from: { x: 300, y: 40 },
      to: { x: 500, y: 40 },
    })
    expect(result.shapes[1]).toMatchObject({
      x: 50,
      y: 25,
      width: 60,
      height: 50,
    })
  })

  it('evaluates decimal, unary, and grouped arithmetic without treating decimals as shape refs', () => {
    const result = parseLixScript(`
      rect r at 1.5 + 2.5, -5 + 10 size 10x10
      rect g at (2 + 3) * 4, --6 size 10x10
    `)

    expect(result.errors).toEqual([])
    expect(result.shapes[0]).toMatchObject({ x: 4, y: 5 })
    expect(result.shapes[1]).toMatchObject({ x: 20, y: 6 })
  })

  it('reports errors for invalid coordinates, undefined variables, malformed expressions, and division by zero', () => {
    const result = parseLixScript(`
      line badCoords from 10, to 20, 30
      line badToken from 10 @ 20 to 30, 40
      line missingVar from $nope, 40 to 500, 40
      rect divZero at 10 / 0, 20 size 10x10
    `)

    expect(result.errors).toHaveLength(4)
    expect(result.errors[0].line).toBe(2)
    expect(result.errors[1].line).toBe(3)
    expect(result.errors[2].line).toBe(4)
    expect(result.errors[3].line).toBe(5)
    expect(result.errors[2].message).toContain('$nope')
    expect(result.errors[3].message).toContain('Division by zero')
  })

  it('resolves deferred coordinate refs on lines and arrows', () => {
    const result = parseLixScript(`
      rect a at 10, 20 size 100x50
      line l from a.right + 20, a.bottom to 300, 100
      arrow arr from a.centerX, a.top - 10 to a.right, a.centerY
    `)
    const refErrors = []
    resolveShapeRefs(result.shapes, refErrors)

    expect(result.errors).toEqual([])
    expect(refErrors).toEqual([])
    expect(result.shapes[1]).toMatchObject({
      from: { x: 130, y: 70 },
      to: { x: 300, y: 100 },
    })
    expect(result.shapes[2]).toMatchObject({
      from: { x: 60, y: 10 },
      to: { x: 110, y: 45 },
    })
  })

  it('resolves deferred width/height refs and full arithmetic expressions over shape props', () => {
    const result = parseLixScript(`
      rect a at 10, 20 size 100x50
      rect b at a.width * 2, a.height + 10 size a.width x a.height
      rect c at b.right + 15, b.y size 40x20
    `)
    const refErrors = []
    resolveShapeRefs(result.shapes, refErrors)

    expect(result.errors).toEqual([])
    expect(refErrors).toEqual([])
    expect(result.shapes[1]).toMatchObject({
      x: 200,
      y: 60,
      width: 100,
      height: 50,
    })
    expect(result.shapes[2]).toMatchObject({
      x: 315,
      y: 60,
      width: 40,
      height: 20,
    })
  })

  it('reports errors for missing shape refs, unknown properties, and cycles instead of silently zeroing', () => {
    const missing = parseLixScript('rect a at missing.right + 10, 20 size 100x50')
    const missingErrors = []
    resolveShapeRefs(missing.shapes, missingErrors)
    expect(missingErrors).toHaveLength(1)
    expect(missingErrors[0].line).toBe(1)
    expect(missingErrors[0].message).toContain('missing.right')

    const bogus = parseLixScript(`
      rect a at 10, 20 size 100x50
      rect b at a.bogus, 20 size 100x50
    `)
    const bogusErrors = []
    resolveShapeRefs(bogus.shapes, bogusErrors)
    expect(bogusErrors).toHaveLength(1)
    expect(bogusErrors[0].line).toBe(3)
    expect(bogusErrors[0].message).toContain('bogus')

    const cycle = parseLixScript(`
      rect a at b.x, 0 size 10x10
      rect b at a.x, 0 size 10x10
    `)
    const cycleErrors = []
    resolveShapeRefs(cycle.shapes, cycleErrors)
    expect(cycleErrors).toHaveLength(2)
  })
})
