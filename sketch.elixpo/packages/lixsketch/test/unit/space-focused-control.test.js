import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installEngineShortcuts, isKeyboardFocusedControl } from '../../src/EngineShortcuts.js'

const element = (tagName) => {
  const node = { tagName, isContentEditable: false }
  node.closest = (selector) => (tagName === 'BUTTON' && selector.includes('button') ? node : null)
  return node
}

describe('Space on focused controls (#455)', () => {
  let listeners, uninstall

  beforeEach(() => {
    listeners = {}
    const events = {
      addEventListener: (name, fn) => { (listeners[name] ??= []).push(fn) },
      removeEventListener: () => {},
    }
    vi.stubGlobal('document', { ...events, querySelector: () => null })
    vi.stubGlobal('window', { ...events })
    uninstall = installEngineShortcuts({ setActiveTool: vi.fn(), activeTool: 'select' })
  })
  afterEach(() => { uninstall?.(); vi.unstubAllGlobals() })

  const fire = (name, event) => { for (const listener of listeners[name]) listener(event) }
  const press = (code, key, target) => {
    const event = { code, key, target, preventDefault: vi.fn() }
    fire('keydown', event)
    return event
  }

  it('leaves Space to a button focused with the keyboard', () => {
    const event = press('Space', ' ', element('BUTTON'))
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(window.__spacePanActive).not.toBe(true)
  })

  it('still pans after a toolbar button was clicked with the mouse', () => {
    const button = element('BUTTON')
    fire('pointerdown', { target: button })
    press('Space', ' ', button)
    expect(window.__spacePanActive).toBe(true)
  })

  it('activates a clicked button again once Tab returns to it', () => {
    const button = element('BUTTON')
    fire('pointerdown', { target: button })
    press('Tab', 'Tab', button)
    expect(press('Space', ' ', button).preventDefault).not.toHaveBeenCalled()
  })

  it('still pans when the canvas has focus', () => {
    press('Space', ' ', element('BODY'))
    expect(window.__spacePanActive).toBe(true)
  })

  it('handles targets without DOM methods', () => {
    expect(isKeyboardFocusedControl(null)).toBe(false)
    expect(isKeyboardFocusedControl({})).toBe(false)
  })
})
