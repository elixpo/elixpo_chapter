import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Drives the real useAutoSave hook through a tiny effect runtime, with the
// stores, browser globals and storage stubbed.
const h = vi.hoisted(() => ({
  hooks: [],
  cursor: 0,
  queued: [],
  collab: {},
  ui: {},
  localSaves: [],
}))

vi.mock('react', () => ({
  useRef: (initial) => {
    const i = h.cursor++
    h.hooks[i] ??= { current: initial }
    return h.hooks[i]
  },
  useEffect: (effect, deps) => {
    const i = h.cursor++
    const prev = h.hooks[i]
    if (prev && deps.every((dep, n) => Object.is(dep, prev.deps[n]))) return
    h.queued.push({ i, effect, deps, prev })
  },
}))
vi.mock('@/store/useCollabStore', () => ({
  default: Object.assign((select) => select(h.collab), { getState: () => h.collab }),
}))
vi.mock('@/store/useUIStore', () => ({
  default: { getState: () => h.ui },
  normalizeSceneColorsForTheme: () => {},
}))
vi.mock('@/store/useAuthStore', () => ({
  WORKER_URL: 'https://worker.test',
  default: { getState: () => ({ isAuthenticated: false }) },
}))
vi.mock('@/hooks/useSessionID', () => ({ getSessionID: () => 'session' }))
vi.mock('@/hooks/useGuestProfile', () => ({
  useProfileStore: { getState: () => ({ profile: { id: 'guest-1' } }) },
}))
vi.mock('@/utils/encryption', () => ({ encrypt: async (json) => json, generateKey: async () => 'key' }))
vi.mock('@/utils/sceneLocalStore', () => {
  const record = (_key, scene) => { h.localSaves.push(scene.shapes.length); return { skipped: false } }
  return {
    gcLocalScenes: () => {},
    readSceneLocal: async () => null,
    saveSceneLocal: async (key, scene) => record(key, scene),
    saveSceneLocalSync: record,
  }
})

let useAutoSave, triggerCloudSync, observers, uploads, listeners

function render() {
  h.cursor = 0
  h.queued = []
  useAutoSave()
  for (const { prev } of h.queued) prev?.cleanup?.()
  for (const { i, effect, deps } of h.queued) h.hooks[i] = { deps, cleanup: effect() }
}

const node = (isCursor = false) => ({ closest: () => (isCursor ? {} : null) })
const mutate = (record) => {
  for (const o of observers) if (o.active) o.callback([record])
}
const draw = () => {
  window.shapes.push({ id: window.shapes.length })
  mutate({ type: 'childList', target: node(), addedNodes: [node()], removedNodes: [] })
}
const joinRoom = (isAdmin) => { Object.assign(h.collab, { roomId: 'session', connected: true, isAdmin }); render() }
const fire = (name) => {
  for (const fn of [...(listeners[name] || [])]) fn()
}
const eventTarget = () => ({
  addEventListener: (name, fn) => { listeners[name] = [...(listeners[name] || []), fn] },
  removeEventListener: (name, fn) => { listeners[name] = (listeners[name] || []).filter((f) => f !== fn) },
})

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  observers = []
  uploads = []
  listeners = {}
  Object.assign(h, {
    hooks: [],
    localSaves: [],
    collab: { roomId: null, connected: false, isAdmin: false },
    ui: {
      workspaceName: 'Test',
      saveStatus: 'local',
      setSaveStatus: (status) => { h.ui.saveStatus = status },
      setCanvasLoading: () => {},
      loadEncryptionKeyForSession: () => 'key',
    },
  })
  const store = new Map()
  vi.stubGlobal('localStorage', {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
    key: () => null,
    length: 0,
  })
  vi.stubGlobal('document', { visibilityState: 'visible', getElementById: () => null, ...eventTarget() })
  vi.stubGlobal('requestAnimationFrame', () => 0)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.stubGlobal('MutationObserver', class {
    constructor(callback) { this.callback = callback; observers.push(this) }
    observe() { this.active = true }
    disconnect() { this.active = false }
    takeRecords() { return [] }
  })
  vi.stubGlobal('fetch', async (_url, options) => {
    if (options?.method !== 'POST') return { ok: false }
    uploads.push(JSON.parse(JSON.parse(options.body).encryptedData).shapes.length)
    return { ok: true, status: 200, json: async () => ({ revision: uploads.length }) }
  })
  vi.stubGlobal('window', {
    location: { hostname: 'localhost', reload: vi.fn() },
    confirm: vi.fn(() => true),
    shapes: [],
    svg: eventTarget(),
    __sessionID: 'session',
    __sceneSerializer: { save: () => ({ format: 'lixsketch', shapes: [...window.shapes] }) },
    ...eventTarget(),
  })
  const module = await import('../../../../src/hooks/useAutoSave.js')
  useAutoSave = module.default
  triggerCloudSync = module.triggerCloudSync

  // One shape drawn and saved before going live, as in the bug report.
  render()
  draw()
  await vi.advanceTimersByTimeAsync(3000)
  expect(h.localSaves.at(-1)).toBe(1)
})

afterEach(async () => {
  for (const hook of h.hooks) hook?.cleanup?.()
  await vi.advanceTimersByTimeAsync(0) // let in-flight saves settle before the globals go
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('autosave in a live room (#379)', () => {
  it('keeps saving edits locally', async () => {
    joinRoom(true)
    draw()
    draw()
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.localSaves.at(-1)).toBe(3)
  })

  it('flushes edits when the tab closes', () => {
    joinRoom(true)
    draw()
    draw()
    fire('pagehide')
    expect(h.localSaves.at(-1)).toBe(3)
  })

  it('uploads the current canvas on a manual save, even when no change was tracked', async () => {
    joinRoom(true)
    window.shapes.push({ id: 1 }, { id: 2 })
    expect(await triggerCloudSync()).toBe(true)
    expect(uploads).toEqual([3])
    expect(h.localSaves.at(-1)).toBe(3)
  })

  it.each([[true, [2]], [false, []]])('automatic cloud sync with isAdmin=%s uploads %j', async (isAdmin, expected) => {
    joinRoom(isAdmin)
    draw()
    document.visibilityState = 'hidden'
    fire('visibilitychange')
    await vi.advanceTimersByTimeAsync(0)
    expect(uploads).toEqual(expected)
  })

  it('ignores remote cursor movement', async () => {
    joinRoom(true)
    const saves = h.localSaves.length
    mutate({ type: 'childList', target: node(), addedNodes: [node(true)], removedNodes: [] })
    mutate({ type: 'attributes', target: node(true), addedNodes: [], removedNodes: [] })
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.localSaves.length).toBe(saves)
  })

  it('does not prompt about, or auto-upload, a published template', async () => {
    h.ui.templateSlug = 'template'
    joinRoom(true)
    draw()
    await vi.advanceTimersByTimeAsync(3000)
    document.visibilityState = 'hidden'
    fire('visibilitychange')
    await vi.advanceTimersByTimeAsync(0)
    expect(window.confirm).not.toHaveBeenCalled()
    expect(h.localSaves.at(-1)).toBe(2)
    expect(uploads).toEqual([])
  })
})
