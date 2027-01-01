import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Runs the real useAutoSave restore against a stubbed cloud, then switches
// tabs, which is what used to upload the blank canvas.
const h = vi.hoisted(() => ({ cleanups: [], ui: {}, key: null, local: null, localSaves: [], toasts: [] }))

vi.mock('react', () => ({
  useRef: (current) => ({ current }),
  useEffect: (effect) => { h.cleanups.push(effect()) },
}))
vi.mock('@/store/useCollabStore', () => {
  const state = { roomId: null, connected: false, isAdmin: false }
  return { default: Object.assign((select) => select(state), { getState: () => state }) }
})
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
vi.mock('@/utils/toast', () => ({ showToast: (message) => { h.toasts.push(message) } }))
vi.mock('@/utils/encryption', () => ({
  generateKey: async () => 'new-key',
  encrypt: async (json, key) => `${key}|${json}`,
  decrypt: async (data, key) => {
    if (!data.startsWith(`${key}|`)) throw new Error('OperationError')
    return data.slice(key.length + 1)
  },
}))
vi.mock('@/utils/sceneLocalStore', () => {
  const record = (_key, scene) => { h.localSaves.push(scene.shapes.length); return { skipped: false } }
  return {
    gcLocalScenes: () => {},
    readSceneLocal: async () => h.local,
    saveSceneLocal: async (key, scene) => record(key, scene),
    saveSceneLocalSync: record,
  }
})

const scene = (count) => ({ format: 'lixsketch', shapes: Array.from({ length: count }, (_, id) => ({ id })) })
const cloudRow = { ok: true, json: async () => ({ encryptedData: `key|${JSON.stringify(scene(3))}`, revision: 4 }) }

let listeners, uploads, loadResponse, triggerCloudSync, mutate

const eventTarget = () => ({
  addEventListener: (name, fn) => { listeners[name] = [...(listeners[name] || []), fn] },
  removeEventListener: () => {},
})

async function open() {
  const module = await import('../../../../src/hooks/useAutoSave.js')
  triggerCloudSync = module.triggerCloudSync
  module.default()
  await vi.advanceTimersByTimeAsync(1500)
}

async function drawAndSwitchTab() {
  window.shapes.push({ id: 'new' })
  mutate([{ type: 'attributes', target: { closest: () => null } }])
  await vi.advanceTimersByTimeAsync(3000)
  document.visibilityState = 'hidden'
  for (const fn of listeners.visibilitychange) fn()
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetModules()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  listeners = {}
  uploads = []
  loadResponse = cloudRow
  Object.assign(h, {
    cleanups: [], key: 'key', local: null, localSaves: [], toasts: [],
    ui: {
      setSaveStatus: (status) => { h.ui.saveStatus = status },
      setCanvasLoading: () => {},
      loadEncryptionKeyForSession: () => h.key,
      setSessionEncryptionKey: (key) => { h.key = key },
    },
  })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {}, key: () => null, length: 0 })
  vi.stubGlobal('document', { visibilityState: 'visible', getElementById: () => null, ...eventTarget() })
  vi.stubGlobal('CustomEvent', class {})
  vi.stubGlobal('MutationObserver', class {
    constructor(callback) { mutate = callback }
    observe() {}
    disconnect() {}
    takeRecords() { return [] }
  })
  vi.stubGlobal('fetch', async (_url, options) => {
    if (options?.method !== 'POST') return loadResponse
    uploads.push(JSON.parse(options.body).encryptedData)
    return { ok: true, status: 200, json: async () => ({ revision: 5 }) }
  })
  vi.stubGlobal('window', {
    location: { hostname: 'localhost' },
    shapes: [],
    svg: eventTarget(),
    dispatchEvent: () => {},
    __sessionID: 'session',
    __sketchInteractionReady: true,
    __sceneSerializer: {
      save: () => ({ format: 'lixsketch', shapes: [...window.shapes] }),
      load: (data) => { window.shapes = [...data.shapes] },
    },
    ...eventTarget(),
  })
})

afterEach(async () => {
  for (const cleanup of h.cleanups) cleanup?.()
  await vi.advanceTimersByTimeAsync(0)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('failed canvas restore (#378)', () => {
  it.each([
    ['the load request fails', () => { loadResponse = { ok: false } }],
    ['the key is missing', () => { h.key = null }],
    ['the key is wrong', () => { h.key = 'other' }],
  ])('saves nothing when %s', async (_name, arrange) => {
    arrange()
    const key = h.key
    await open()
    expect(h.toasts).toHaveLength(1)
    await drawAndSwitchTab()
    expect(await triggerCloudSync()).toBe(false)
    expect(uploads).toEqual([])
    expect(h.localSaves).toEqual([])
    expect(h.key).toBe(key)
    expect(h.ui.saveStatus).toBe('failed')
  })

  it('keeps local saves but never re-keys the cloud scene when only a local copy is readable', async () => {
    h.key = null
    h.local = { scene: scene(2), savedAt: 1 }
    await open()
    await drawAndSwitchTab()
    expect(await triggerCloudSync()).toBe(false)
    expect(uploads).toEqual([])
    expect(h.key).toBe(null)
    expect(h.localSaves.at(-1)).toBe(3)
  })

  it('still syncs a canvas that was restored from the cloud', async () => {
    await open()
    await drawAndSwitchTab()
    expect(h.toasts).toEqual([])
    expect(uploads).toHaveLength(1)
    expect(h.localSaves.at(-1)).toBe(4)
  })

  it('still saves a canvas that has no cloud copy', async () => {
    loadResponse = { ok: true, json: async () => ({ missing: true }) }
    await open()
    await drawAndSwitchTab()
    expect(h.toasts).toEqual([])
    expect(h.localSaves.at(-1)).toBe(1)
    expect(await triggerCloudSync()).toBe(true)
  })
})
