import { describe, expect, it, vi } from 'vitest'
import {
  applyContainerLabel,
  readContainerLabel,
  serializeContainerLabel,
} from '../../src/core/ShapeLabelState.js'

describe('serializeContainerLabel', () => {
  it('keeps explicit rectangle size and label fields', () => {
    const shape = {
      shapeName: 'rect',
      label: 'Box',
      labelWrap: false,
      labelColor: '#ff0000',
      labelFontSize: 14,
      width: 100,
      height: 50,
      userWidth: 120,
      userHeight: 80,
    }
    expect(serializeContainerLabel(shape)).toEqual({
      label: 'Box',
      labelWrap: false,
      labelColor: '#ff0000',
      labelFontSize: 14,
      userWidth: 120,
      userHeight: 80,
    })
  })

  it('keeps explicit circle radii and omits rectangle size', () => {
    const shape = {
      shapeName: 'circle',
      label: 'Circle',
      rx: 40,
      ry: 30,
      userRx: 44,
      userRy: 33,
    }
    const state = serializeContainerLabel(shape)
    expect(state.userRx).toBe(44)
    expect(state.userRy).toBe(33)
    expect(state).not.toHaveProperty('userWidth')
    expect(state).not.toHaveProperty('userHeight')
  })

  it('falls back to width/height or rx/ry when no explicit size is set', () => {
    expect(serializeContainerLabel({ shapeName: 'rectangle', width: 100, height: 50 })).toMatchObject({
      userWidth: 100,
      userHeight: 50,
    })
    expect(serializeContainerLabel({ shapeName: 'circle', rx: 40, ry: 30 })).toMatchObject({
      userRx: 40,
      userRy: 30,
    })
  })

  it('falls back when explicit sizes are non-finite', () => {
    const rect = serializeContainerLabel({
      shapeName: 'rect',
      width: 100,
      height: 50,
      userWidth: Number.NaN,
      userHeight: Number.POSITIVE_INFINITY,
    })
    expect(rect.userWidth).toBe(100)
    expect(rect.userHeight).toBe(50)

    const circle = serializeContainerLabel({
      shapeName: 'circle',
      rx: 40,
      ry: 30,
      userRx: Number.NaN,
      userRy: Number.NEGATIVE_INFINITY,
    })
    expect(circle.userRx).toBe(40)
    expect(circle.userRy).toBe(30)
  })

  it('defaults labelWrap to true and keeps false when set', () => {
    expect(serializeContainerLabel({}).labelWrap).toBe(true)
    expect(serializeContainerLabel({ labelWrap: false }).labelWrap).toBe(false)
    expect(serializeContainerLabel({ labelWrap: true }).labelWrap).toBe(true)
  })

  it('drops theme foreground colours and persists other colours', () => {
    for (const color of ['#fff', '#ffffff', '#000', '#000000', '#FFF', '#FFFFFF', '#000', '#000000']) {
      expect(serializeContainerLabel({ labelColor: color })).not.toHaveProperty('labelColor')
    }
    expect(serializeContainerLabel({ labelColor: '#123456' }).labelColor).toBe('#123456')
    expect(serializeContainerLabel({ labelColor: 'crimson' }).labelColor).toBe('crimson')
  })

  it('non-finite label font sizes are not persisted', () => {
    expect(serializeContainerLabel({ labelFontSize: Number.NaN })).not.toHaveProperty('labelFontSize')
    expect(serializeContainerLabel({ labelFontSize: 16 }).labelFontSize).toBe(16)
  })
})

describe('readContainerLabel', () => {
  it('reads new-format rectangle and circle data', () => {
    expect(
      readContainerLabel({
        type: 'rect',
        label: 'Hello',
        labelWrap: false,
        labelColor: '#00ff00',
        labelFontSize: 16,
        userWidth: 120,
        userHeight: 80,
      }),
    ).toEqual({
      label: 'Hello',
      labelWrap: false,
      labelColor: '#00ff00',
      labelFontSize: 16,
      userWidth: 120,
      userHeight: 80,
    })

    expect(
      readContainerLabel({
        type: 'circle',
        label: 'Ring',
        userRx: 44,
        userRy: 33,
      }),
    ).toEqual({
      label: 'Ring',
      labelWrap: true,
      userRx: 44,
      userRy: 33,
    })
  })

  it('reads legacy label fields from options', () => {
    expect(
      readContainerLabel({
        type: 'rect',
        options: {
          label: 'Legacy label',
          labelWrap: false,
          labelColor: '#abcdef',
          labelFontSize: 12,
        },
        width: 200,
        height: 90,
      }),
    ).toEqual({
      label: 'Legacy label',
      labelWrap: false,
      labelColor: '#abcdef',
      labelFontSize: 12,
      userWidth: 200,
      userHeight: 90,
    })
  })

  it('prefers top-level fields over legacy options and accepts missing fields', () => {
    const data = {
      type: 'rect',
      label: 'Top',
      labelColor: '#111111',
      options: { label: 'Legacy', labelColor: '#222222', labelFontSize: 10 },
    }
    const state = readContainerLabel(data)
    expect(state.label).toBe('Top')
    expect(state.labelColor).toBe('#111111')
    expect(state.labelFontSize).toBe(10)

    const empty = readContainerLabel({ type: 'rect' })
    expect(empty.label).toBe('')
    expect(empty.labelWrap).toBe(true)
    expect(empty).not.toHaveProperty('labelColor')
    expect(empty).not.toHaveProperty('labelFontSize')
    expect(empty.userWidth).toBeUndefined()
    expect(empty.userHeight).toBeUndefined()
  })

  it('falls back to raw sizes when serialized sizes are non-finite or missing', () => {
    const rect = readContainerLabel({
      type: 'rect',
      userWidth: Number.NaN,
      width: 100,
      userHeight: Number.POSITIVE_INFINITY,
      height: 50,
    })
    expect(rect.userWidth).toBe(100)
    expect(rect.userHeight).toBe(50)

    const circle = readContainerLabel({
      type: 'circle',
      userRx: Number.NaN,
      rx: 40,
      userRy: undefined,
      ry: 30,
    })
    expect(circle.userRx).toBe(40)
    expect(circle.userRy).toBe(30)
  })
})

describe('applyContainerLabel', () => {
  it('calls shape.applyLabelState with the read state', () => {
    const shape = { applyLabelState: vi.fn() }
    const data = { type: 'rect', label: 'Applied', labelWrap: false, userWidth: 120, userHeight: 80 }
    expect(applyContainerLabel(shape, data)).toBe(shape)
    expect(shape.applyLabelState).toHaveBeenCalledTimes(1)
    expect(shape.applyLabelState).toHaveBeenCalledWith(readContainerLabel(data))
  })

  it('is a no-op for null or shapes without applyLabelState', () => {
    expect(applyContainerLabel(null, { type: 'rect', label: 'x' })).toBeNull()
    const shape = { label: 'untouched' }
    expect(applyContainerLabel(shape, { type: 'rect', label: 'new' })).toBe(shape)
    expect(shape).toEqual({ label: 'untouched' })
  })
})

describe('round trip', () => {
  it('keeps label, wrap, colour, font size and rectangle size', () => {
    const shape = {
      shapeName: 'rect',
      label: 'Round trip',
      labelWrap: false,
      labelColor: '#336699',
      labelFontSize: 18,
      width: 100,
      height: 50,
      userWidth: 140,
      userHeight: 70,
    }
    const data = { ...serializeContainerLabel(shape), type: 'rect' }
    expect(readContainerLabel(data)).toEqual({
      label: 'Round trip',
      labelWrap: false,
      labelColor: '#336699',
      labelFontSize: 18,
      userWidth: 140,
      userHeight: 70,
    })
  })

  it('keeps label fields and circle radii', () => {
    const shape = {
      shapeName: 'circle',
      label: 'Round circle',
      labelColor: '#abcdef',
      labelFontSize: 12,
      rx: 40,
      ry: 30,
      userRx: 48,
      userRy: 36,
    }
    const data = { ...serializeContainerLabel(shape), type: 'circle' }
    expect(readContainerLabel(data)).toEqual({
      label: 'Round circle',
      labelWrap: true,
      labelColor: '#abcdef',
      labelFontSize: 12,
      userRx: 48,
      userRy: 36,
    })
  })
})
