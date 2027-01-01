import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ viewMode: true }))

vi.mock('react', () => ({ useEffect: (effect) => { effect() } }))
vi.mock('@/store/useSketchStore', () => ({ default: { getState: () => h } }))

import useViewModeGuard, { isEditingShortcut } from '../../../../src/hooks/useViewModeGuard.js'

const canvas = { tagName: 'BODY', closest: () => null }
const button = { tagName: 'BUTTON', closest: () => button }
const input = { tagName: 'INPUT', closest: () => null }
const press = (key, { ctrl = false, target = canvas } = {}) => ({
  key, ctrlKey: ctrl, metaKey: false, target, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn(),
})

let listeners
beforeEach(() => {
  h.viewMode = true
  listeners = {}
  vi.stubGlobal('window', {
    addEventListener: (name, fn, capture) => { listeners[name] = { fn, capture } },
    removeEventListener: () => {},
  })
  useViewModeGuard()
})
afterEach(() => vi.unstubAllGlobals())

describe('View mode keyboard guard (#448)', () => {
  it.each(['v', 'x', 'd', 'z', 'Z', 'y', 'g', 'a', ']'])('stops Ctrl+%s before the engine sees it', (key) => {
    const event = press(key, { ctrl: true })
    listeners.keydown.fn(event)
    expect(listeners.keydown.capture).toBe(true)
    expect(event.stopImmediatePropagation).toHaveBeenCalled()
    expect(event.preventDefault).toHaveBeenCalled()
  })

  it.each(['Delete', 'Backspace', 'Enter', 'ArrowDown'])('stops %s', (key) => {
    const event = press(key)
    listeners.keydown.fn(event)
    expect(event.stopImmediatePropagation).toHaveBeenCalled()
  })

  it('blocks pasting images', () => {
    const event = press('')
    listeners.paste.fn(event)
    expect(event.stopImmediatePropagation).toHaveBeenCalled()
  })

  it('does nothing outside View mode', () => {
    h.viewMode = false
    const event = press('v', { ctrl: true })
    listeners.keydown.fn(event)
    listeners.paste.fn(event)
    expect(event.stopImmediatePropagation).not.toHaveBeenCalled()
  })

  it('leaves viewing shortcuts, text fields and focused buttons alone', () => {
    for (const key of ['c', '0', '+', 's', 'f']) expect(isEditingShortcut(press(key, { ctrl: true }))).toBe(false)
    expect(isEditingShortcut(press('Escape'))).toBe(false)
    expect(isEditingShortcut(press('z', { ctrl: true, target: input }))).toBe(false)
    expect(isEditingShortcut(press('Enter', { target: button }))).toBe(false)
  })
})
