import { describe, expect, it } from 'vitest'
import { boundsPoints, pointInPolygon } from '../../src/tools/lassoGeometry.js'

const p = (x, y) => ({ x, y })
const square = [p(0, 0), p(10, 0), p(10, 10), p(0, 10)]

describe('pointInPolygon', () => {
  it('distinguishes interior and exterior points', () => {
    expect(pointInPolygon(p(4, 3), square)).toBe(true)
    expect(pointInPolygon(p(12, 3), square)).toBe(false)
  })

  const elbow = [p(0, 0), p(10, 0), p(10, 4), p(4, 4), p(4, 10), p(0, 10)]
  it('excludes the notch of a concave polygon', () => {
    expect(pointInPolygon(p(2, 7), elbow)).toBe(true)
    expect(pointInPolygon(p(7, 7), elbow)).toBe(false)
  })

  it('counts crossings correctly level with a horizontal edge', () => {
    expect(pointInPolygon(p(2, 4), elbow)).toBe(true)
    expect(pointInPolygon(p(-1, 4), elbow)).toBe(false)
  })
})

const stroke = { shapeName: 'freehandStroke', points: [[10, 20], [60, 20], [110, 20]] }
const rectangle = { shapeName: 'rectangle', x: 2, y: 3, width: 8, height: 4 }
const samples = [p(2, 3), p(10, 3), p(10, 7), p(2, 7), p(6, 5)]

describe('boundsPoints', () => {
  it('returns rectangle corners and center', () => {
    expect(boundsPoints(rectangle)).toEqual(samples)
  })

  it('uses the circle center and both radii', () => {
    expect(boundsPoints({ shapeName: 'circle', x: 6, y: 5, rx: 4, ry: 2 })).toEqual(samples)
  })

  it('accepts fallback bounds for shapes without dimensions', () => {
    expect(boundsPoints({}, () => rectangle)).toEqual(samples)
  })

  it.each(['line', 'arrow'])('keeps %s endpoints unchanged', (shapeName) => {
    const startPoint = p(3, 4), endPoint = p(7, 8)
    expect(boundsPoints({ shapeName, startPoint, endPoint, rotation: 90 })).toEqual([startPoint, endPoint])
  })

  it('rotates rectangle corners around the center', () => {
    const points = boundsPoints({ ...rectangle, rotation: 90 })
    const expected = [p(8, 1), p(8, 9), p(4, 9), p(4, 1), p(6, 5)]
    expected.forEach(({ x, y }, i) => {
      expect(points[i].x).toBeCloseTo(x)
      expect(points[i].y).toBeCloseTo(y)
    })
  })

  it('preserves unrotated stroke coordinates', () => {
    expect(boundsPoints(stroke)).toEqual([p(10, 20), p(60, 20), p(110, 20)])
  })

  it('rotates an asymmetric stroke around its bounds, independent of point density', () => {
    const points = [[2, 3], [3, 4], [4, 4], [10, 7]]
    const rotated = boundsPoints({ ...stroke, points, rotation: -90 })
    expect(rotated[1].x).toBeCloseTo(5)
    expect(rotated[1].y).toBeCloseTo(8)
  })

  it('uses even the unsampled last point to compute the rotation center', () => {
    const points = Array.from({ length: 18 }, (_, i) => [i, 2])
    const rotated = boundsPoints({ ...stroke, points, rotation: 90 })
    expect(rotated).toHaveLength(9)
    rotated.forEach(({ x, y }, i) => {
      expect(x).toBeCloseTo(8.5)
      expect(y).toBeCloseTo(2 * i - 6.5)
    })
  })
})

describe('freehand lasso selection', () => {
  const horizontal = [p(5, 15), p(115, 15), p(115, 25), p(5, 25)]
  const vertical = [p(55, -35), p(65, -35), p(65, 75), p(55, 75)]

  it.each([0, 90])('selects only the visible stroke at %i degrees', (rotation) => {
    const points = boundsPoints({ ...stroke, rotation })
    expect(points.every(point => pointInPolygon(point, horizontal))).toBe(rotation === 0)
    expect(points.every(point => pointInPolygon(point, vertical))).toBe(rotation === 90)
  })
})
