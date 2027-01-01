import { describe, expect, it } from 'vitest'

import {
  isValidExpression,
  parseExpression,
} from '../../src/core/GraphMathParser.js'

describe('GraphMathParser', () => {
  it('parses y expressions with implicit multiplication', () => {
    const fn = parseExpression('y = 2x + 3')

    expect(fn).toBeTypeOf('function')
    expect(fn(4)).toBe(11)
  })

  it('parses named functions and right-associative powers', () => {
    const fn = parseExpression('f(x) = 2 ^ 3 ^ 2')

    expect(fn(0)).toBe(512)
  })

  it('parses functions and constants', () => {
    const fn = parseExpression('sin(x) + cos(x) + pi')

    expect(fn(0)).toBeCloseTo(1 + Math.PI)
  })

  it('returns NaN for division by zero without throwing', () => {
    const fn = parseExpression('1 / (x - 1)')

    expect(() => fn(1)).not.toThrow()
    expect(fn(1)).toBeNaN()
  })

  it.each(['x +', '()', '2(x + 1', 'sin(x, 2)', 'x) + 1'])('rejects malformed expressions: %s', (input) => {
    expect(parseExpression(input)).toBeNull()
    expect(isValidExpression(input)).toBe(false)
  })

  it('accepts valid expressions outside their domain at both validation points', () => {
    expect(parseExpression('sqrt(x - 2)')(6)).toBe(2)
  })

  it.each([null, undefined, 42, '', '   ', '😀'])('rejects empty or unsupported input: %s', (input) => {
    expect(parseExpression(input)).toBeNull()
    expect(isValidExpression(input)).toBe(false)
  })

  it('ignores surrounding whitespace', () => {
    const fn = parseExpression('  \n\t y = sqrt(  x  )  ')

    expect(fn(81)).toBe(9)
  })

  it('handles a long valid expression', () => {
    const input = Array.from({ length: 1_000 }, () => 'x').join(' + ')
    const fn = parseExpression(input)

    expect(fn).toBeTypeOf('function')
    expect(fn(2)).toBe(2_000)
  })

  it('gives exponentiation higher precedence than unary negation', () => {
    expect(parseExpression('-x^2')(3)).toBe(-9)
    expect(parseExpression('(-x)^2')(3)).toBe(9)
    expect(parseExpression('-2^2')(0)).toBe(-4)
    expect(parseExpression('-2^3^2')(0)).toBe(-512)
    expect(parseExpression('2^-1')(0)).toBe(0.5)
    expect(parseExpression('e^-x')(1)).toBeCloseTo(Math.exp(-1))
  })

  it('handles chained unary signs', () => {
    expect(parseExpression('--x')(3)).toBe(3)
    expect(parseExpression('+-x')(3)).toBe(-3)
    expect(parseExpression('-(+x)')(3)).toBe(-3)
    expect(parseExpression('---2')(0)).toBe(-2)
  })

  it('recognizes uppercase and mixed-case function names in implicit multiplication', () => {
    expect(parseExpression('SIN(x)')(Math.PI / 2)).toBeCloseTo(1)
    expect(parseExpression('COS(0)')(0)).toBeCloseTo(1)
    expect(parseExpression('SQRT(x)')(9)).toBe(3)
    expect(parseExpression('2Sin(x)')(Math.PI / 2)).toBeCloseTo(2)
  })

  it.each([
    [-3, -4],
    [0, 2],
    [1, 4],
    [2.5, 7],
  ])('evaluates 2(x + 1) as implicit multiplication at x=%s', (x, expected) => {
    expect(parseExpression('2(x + 1)')(x)).toBeCloseTo(expected)
  })

  it.each([
    [-3, 8],
    [0, -1],
    [1, 0],
    [2.5, 5.25],
  ])('evaluates (x + 1)(x - 1) as implicit multiplication at x=%s', (x, expected) => {
    expect(parseExpression('(x + 1)(x - 1)')(x)).toBeCloseTo(expected)
  })

  it.each([
    [0, 0],
    [Math.PI / 2, 1],
    [Math.PI, 0],
  ])('evaluates sin(x) as a function call, not multiplication, at x=%s', (x, expected) => {
    expect(parseExpression('sin(x)')(x)).toBeCloseTo(expected)
  })
})
