import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Drives the real useCollaboration hook against a stub room server, with the
// stores, browser globals and encryption stubbed.
const h = vi.hoisted(() => ({ cleanup: null, collab: {}, ui: {} }))

vi.mock('react', () => ({
  useRef: (initial) => ({ current: initial }),
  useEffect: (effect) => { h.cleanup = effect() },
}))
vi.mock('@/store/useCollabStore', () => ({ default: { getState: () => h.collab } }))
vi.mock('@/store/useUIStore', () => ({ default: { getState: () => h.ui } }))
vi.mock('@/store/useAuthStore', () => ({ default: { getState: () => ({ user: null }) } }))
vi.mock('@/hooks/useGuestProfile', () => ({ useProfileStore: { getState: () => ({ profile: null }) } }))
vi.mock('@/lib/env', () => ({ COLLAB_URL: 'ws://rooms.test' }))
vi.mock('@/utils/encryption', () => ({ encrypt: async (text) => text, decrypt: async (text) => text }))
vi.mock('@/utils/workspaceAuthHeaders', () => ({ getRoomGuestKey: async () => 'guest-key' }))

const rect = (shapeID, x) => ({ type: 'rectangle', shapeID, x, y: 10, width: 50, height: 40, rotation: 0, options: {} })
const scene = (shapes) => ({ format: 'lixsketch', version: 1, name: 'Room', shapes })

let docFromScene, sockets, sentOps, users

// The room answers a join with room-info, and a sync-request with the host's
// scene: one rectangle.
class RoomSocket {
  static CONNECTING = 0
  static OPEN = 1
  constructor() {
    this.readyState = RoomSocket.CONNECTING
    sockets.push(this)
    setTimeout(() => {
      this.readyState = RoomSocket.OPEN
      this.onopen?.()
      this.reply({ type: 'room-info', protocol: 2, seq: 0, users })
    }, 50)
  }
  reply(msg) { this.onmessage?.({ data: JSON.stringify(msg) }) }
  send(data) {
    const msg = JSON.parse(data)
    if (msg.type === 'sync-request') {
      const payload = JSON.stringify({ v: 2, doc: docFromScene(scene([rect('host-rect', 10)])), seq: 0 })
      setTimeout(() => this.reply({ type: 'sync-response', v: 2, payload }), 50)
    }
    if (msg.type === 'catch-up') setTimeout(() => this.reply({ type: 'catch-up-done', ok: true, yourLastClientSeq: 0 }), 50)
    if (msg.type === 'op') sentOps.push(...JSON.parse(msg.payload).ops)
  }
  close() { this.readyState = 3 }
}

const canvasFinishesLoading = () => {
  window.__sceneSerializer = {
    save: () => structuredClone(scene(window.shapes)),
    load: (data) => { window.shapes = structuredClone(data.shapes) },
  }
}
const draw = (shape) => {
  window.shapes.push(shape)
  window.__collabSceneChanged()
}
const shapeIds = () => window.shapes.map((shape) => shape.shapeID)
const wait = (ms) => vi.advanceTimersByTimeAsync(ms)

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  for (const level of ['log', 'warn']) vi.spyOn(console, level).mockImplementation(() => {})
  sockets = []
  sentOps = []
  users = [{ connectionId: 'host' }, { connectionId: 'guest' }]
  const noop = () => {}
  h.collab = new Proxy({ myRole: 'editor', error: null }, { get: (state, key) => (key in state ? state[key] : noop) })
  h.ui = {
    workspaceName: 'Room',
    sessionEncryptionKey: 'key',
    setSessionEncryptionKey: noop,
    loadEncryptionKeyForSession: () => 'key',
  }
  const events = { addEventListener: noop, removeEventListener: noop }
  vi.stubGlobal('WebSocket', RoomSocket)
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: noop })
  vi.stubGlobal('document', { activeElement: null, querySelector: () => null, getElementById: () => null, ...events })
  // As on a slow connection: the page is up, the canvas engine is still loading.
  vi.stubGlobal('window', { location: { hash: '#key=key', search: '' }, shapes: [], __sketchStoreApi: {}, ...events })
  ;({ docFromScene } = await import('../../src/core/collab/index.js'))
  const { default: useCollaboration } = await import('../../../../src/hooks/useCollaboration.js')
  useCollaboration('room-1')
})

afterEach(() => {
  h.cleanup?.()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('joining a live room before the canvas has loaded (#535)', () => {
  it("shows the host's shapes and sends the guest's edits", async () => {
    await wait(3000)
    canvasFinishesLoading()
    await wait(1000)
    expect(shapeIds()).toEqual(['host-rect'])

    draw(rect('guest-rect', 200))
    await wait(1000)
    expect(sentOps.map((op) => op.id)).toContain('guest-rect')
    expect(shapeIds()).toEqual(['host-rect', 'guest-rect'])
  })

  it('shares the edits of someone who is alone in the room', async () => {
    users = [{ connectionId: 'host' }]
    await wait(3000)
    canvasFinishesLoading()
    await wait(1000)

    draw(rect('first-rect', 200))
    await wait(1000)
    expect(sentOps.map((op) => op.id)).toContain('first-rect')
  })

  it('joins once, and not after leaving the page', async () => {
    h.cleanup()
    canvasFinishesLoading()
    await wait(1000)
    expect(sockets).toHaveLength(0)

    const { default: useCollaboration } = await import('../../../../src/hooks/useCollaboration.js')
    useCollaboration('room-1')
    await wait(3000)
    expect(sockets).toHaveLength(1)
  })
})
