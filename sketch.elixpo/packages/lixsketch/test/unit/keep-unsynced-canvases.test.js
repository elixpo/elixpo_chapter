import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Opens canvases one after another, like page loads in one browser: the real
// session, autosave and local storage code against a stubbed cloud.
const h = vi.hoisted(() => ({ cleanups: [], ui: {} }))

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
vi.mock('@/hooks/useGuestProfile', () => ({
  useProfileStore: { getState: () => ({ profile: { id: 'guest-1' } }) },
}))
vi.mock('@/utils/encryption', () => ({
  encrypt: async (json) => json,
  decrypt: async (json) => json,
  generateKey: async () => 'key',
}))

const A = 'lx-a-1'
const B = 'lx-b-2'
const C = 'lx-c-3'
const DAY = 24 * 60 * 60_000
const sceneKey = (id) => `lixsketch-autosave-${id}`

let store, quota, cloud, refused, uploadsFail, sync, onChange

const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const shapes = () => window.shapes.map((shape) => shape.id)
const isStored = (id) => store.has(sceneKey(id))

function stubPage(url) {
  const { pathname, search, hash } = new URL(url, 'https://sketch.test')
  onChange = []
  const target = () => ({ addEventListener: () => {}, removeEventListener: () => {} })
  vi.stubGlobal('document', { visibilityState: 'visible', getElementById: () => null, ...target() })
  vi.stubGlobal('window', {
    location: { hostname: 'localhost', pathname, search, hash, reload: () => {} },
    history: { replaceState: () => {} },
    shapes: [],
    svg: target(),
    __sketchInteractionReady: true,
    __sceneSerializer: {
      save: () => ({ format: 'lixsketch', shapes: [...window.shapes] }),
      load: (scene) => { window.shapes = [...scene.shapes] },
    },
    dispatchEvent: () => {},
    ...target(),
  })
}

function closePage() {
  for (const cleanup of h.cleanups.splice(0)) cleanup?.()
}

async function open(url) {
  closePage()
  await settle()
  vi.resetModules()
  stubPage(url)
  const { default: useSessionID } = await import('../../../../src/hooks/useSessionID.js')
  const autosave = await import('../../../../src/hooks/useAutoSave.js')
  sync = autosave.triggerCloudSync
  useSessionID()
  autosave.default()
  await settle(3000)
}

async function draw(id) {
  window.shapes.push({ id })
  for (const changed of onChange) changed([{}])
  await settle(3000)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  store = new Map()
  quota = Infinity
  cloud = new Map()
  refused = new Set()
  uploadsFail = false
  h.ui = {
    workspaceName: 'Test',
    setWorkspaceName: () => {},
    setSaveStatus: (status) => { h.ui.saveStatus = status },
    setCanvasLoading: () => {},
    loadEncryptionKeyForSession: () => 'key',
  }
  vi.stubGlobal('localStorage', {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      const used = [...store].reduce((sum, [k, v]) => sum + (k === key ? 0 : v.length), 0)
      if (used + value.length > quota) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' })
      store.set(key, String(value))
    },
    removeItem: (key) => store.delete(key),
    key: (i) => [...store.keys()][i] ?? null,
    get length() { return store.size },
  })
  vi.stubGlobal('CustomEvent', class {})
  vi.stubGlobal('requestAnimationFrame', () => 0)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.stubGlobal('MutationObserver', class {
    constructor(callback) { onChange.push(callback) }
    observe() {}
    disconnect() {}
    takeRecords() { return [] }
  })
  vi.stubGlobal('fetch', async (url, options) => {
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body })
    if (options?.method !== 'POST') {
      const row = cloud.get(new URL(url).searchParams.get('sessionId'))
      return json(200, row || { missing: true })
    }
    const { sessionId, encryptedData } = JSON.parse(options.body)
    if (uploadsFail) return json(500, {})
    if (refused.has(sessionId)) return json(429, {})
    const revision = (cloud.get(sessionId)?.revision || 0) + 1
    cloud.set(sessionId, { encryptedData, revision, updatedAt: new Date().toISOString() })
    return json(200, { revision })
  })
})

afterEach(async () => {
  closePage()
  await settle()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function createSynced(id, shape) {
  await open(`/c/${id}?new=1&preserveLocal=1`)
  await draw(shape)
  expect(await sync()).toBe(true)
}

async function createRefused(id, shape) {
  refused.add(id)
  await open(`/c/${id}?new=1&preserveLocal=1`)
  await draw(shape)
  expect(await sync()).toBe(false)
}

describe('local canvases that are not in the cloud (#377)', () => {
  it('survive opening another canvas', async () => {
    await createSynced(A, 'a')
    await createRefused(B, 'b')
    await open(`/c/${A}`)
    expect(shapes()).toEqual(['a'])
    await open(`/c/${B}`)
    expect(shapes()).toEqual(['b'])
  })

  it('survive opening a canvas that has no local copy', async () => {
    await createRefused(B, 'b')
    await open(`/c/${C}`)
    await open(`/c/${B}`)
    expect(shapes()).toEqual(['b'])
  })

  it.each([`/c/${C}?new=1`, '/c/new'])('survive starting a new canvas at %s', async (url) => {
    await createRefused(B, 'b')
    await open(url)
    expect(shapes()).toEqual([])
    await open(`/c/${B}`)
    expect(shapes()).toEqual(['b'])
  })

  it('survive when only an older version was uploaded', async () => {
    await createSynced(A, 'a1')
    uploadsFail = true
    await draw('a2')
    await open(`/c/${C}`)
    await open(`/c/${A}`)
    expect(shapes()).toEqual(['a1', 'a2'])
  })

  it('survive when the cloud copy has since been deleted', async () => {
    await createSynced(A, 'a')
    cloud.delete(A)
    await open(`/c/${A}`)
    await open(`/c/${C}`)
    await open(`/c/${A}`)
    expect(shapes()).toEqual(['a'])
  })

  it('survive when the cloud copy may have expired', async () => {
    await createSynced(A, 'a')
    closePage()
    vi.setSystemTime(Date.now() + 40 * DAY)
    cloud.delete(A)
    await open(`/c/${C}`)
    await open(`/c/${A}`)
    expect(shapes()).toEqual(['a'])
  })

  it('survive when browser storage is full, and the failed save is shown', async () => {
    await createRefused(B, 'b')
    await open(`/c/${C}?new=1&preserveLocal=1`)
    quota = [...store.values()].reduce((sum, value) => sum + value.length, 0)
    await draw('c')
    expect(h.ui.saveStatus).toBe('failed')
    quota = Infinity
    await open(`/c/${B}`)
    expect(shapes()).toEqual(['b'])
  })
})

describe('local canvases that are in the cloud', () => {
  it.each([`/c/${C}`, `/c/${C}?new=1`])('are still cleaned up when opening %s, and reload from the cloud', async (url) => {
    await createSynced(A, 'a')
    await open(url)
    expect(isStored(A)).toBe(false)
    await open(`/c/${A}`)
    expect(shapes()).toEqual(['a'])
  })

  it('are cleaned up after being loaded from the cloud', async () => {
    await createSynced(A, 'a')
    store.clear()
    await open(`/c/${A}`)
    expect(isStored(A)).toBe(true)
    await open(`/c/${C}`)
    expect(isStored(A)).toBe(false)
  })

  it('make room when browser storage is full', async () => {
    await createSynced(A, 'a'.repeat(50))
    await open(`/c/${C}?new=1&preserveLocal=1`)
    quota = [...store.values()].reduce((sum, value) => sum + value.length, 0)
    await draw('c')
    expect(isStored(A)).toBe(false)
    expect(isStored(C)).toBe(true)
  })
})
