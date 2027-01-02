import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Runs the real useAutoSave restore: the browser copy is shown first, and the
// cloud copy arrives later, when the test releases the held reply.
const h = vi.hoisted(() => ({ cleanups: [], ui: {}, local: null }))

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
vi.mock('@/utils/toast', () => ({ showToast: () => {} }))
vi.mock('@/utils/encryption', () => ({
  generateKey: async () => 'key',
  encrypt: async (json) => json,
  decrypt: async (data) => data,
}))
vi.mock('@/utils/sceneLocalStore', () => ({
  gcLocalScenes: () => {},
  readSceneLocal: async () => h.local,
  saveSceneLocal: async () => ({ skipped: false }),
  saveSceneLocalSync: () => ({ skipped: false }),
}))

const SAVED_AT = Date.parse('2027-01-01T00:00:00Z')
const scene = (...ids) => ({ format: 'lixsketch', shapes: ids.map((shapeID) => ({ shapeID })) })
const ids = () => window.shapes.map((shape) => shape.shapeID)

let uploads, load, mutate, replyFromCloud

const eventTarget = () => ({ addEventListener: () => {}, removeEventListener: () => {} })

// Any canvas mutation, including ones that are not edits, such as hovering.
const touchCanvas = () => mutate([{ type: 'attributes', target: { closest: () => null } }])

async function draw(shapeID) {
  window.shapes.push({ shapeID })
  touchCanvas()
  await vi.advanceTimersByTimeAsync(3000) // long enough to be autosaved
}

async function reload() {
  const module = await import('../../../../src/hooks/useAutoSave.js')
  module.default()
  await vi.advanceTimersByTimeAsync(1500)
}

async function cloudReplies(cloudScene, updatedAt = '2027-01-01 00:00:10') {
  replyFromCloud({
    ok: true,
    json: async () => ({ encryptedData: JSON.stringify(cloudScene), revision: 4, updatedAt }),
  })
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetModules()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  uploads = []
  load = vi.fn((data) => { window.shapes = [...data.shapes] })
  Object.assign(h, {
    cleanups: [],
    local: { scene: scene('first'), savedAt: SAVED_AT },
    ui: {
      setSaveStatus: (status) => { h.ui.saveStatus = status },
      setCanvasLoading: () => {},
      loadEncryptionKeyForSession: () => 'key',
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
  vi.stubGlobal('fetch', async (url, options) => {
    if (options?.method === 'POST') {
      uploads.push(JSON.parse(JSON.parse(options.body).encryptedData).shapes.map((shape) => shape.shapeID))
      return { ok: true, status: 200, json: async () => ({ revision: 5 }) }
    }
    if (url.includes('meta=1')) return { ok: false }
    return new Promise((resolve) => { replyFromCloud = resolve })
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
      load,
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

describe('cloud copy arriving after a reload (#507)', () => {
  it('keeps and uploads a shape that was drawn and autosaved before it arrived', async () => {
    await reload()
    await draw('second')
    await cloudReplies(scene('first'))
    expect(ids()).toEqual(['first', 'second'])
    expect(uploads).toEqual([['first', 'second']])
  })

  it('leaves an unchanged canvas alone when the cloud copy is identical', async () => {
    await reload()
    touchCanvas()
    await vi.advanceTimersByTimeAsync(3000)
    await cloudReplies(scene('first'))
    expect(load).toHaveBeenCalledTimes(1) // only the browser copy
    expect(uploads).toEqual([])
    expect(h.ui.saveStatus).toBe('cloud')
  })

  it('still loads newer work from another device, even after hovering the canvas', async () => {
    await reload()
    touchCanvas()
    await vi.advanceTimersByTimeAsync(3000)
    await cloudReplies(scene('first', 'from-laptop'))
    expect(ids()).toEqual(['first', 'from-laptop'])
    expect(uploads).toEqual([])
    expect(h.ui.saveStatus).toBe('cloud')
  })

  it('still uploads the browser copy when it is newer than the cloud', async () => {
    await reload()
    await cloudReplies(scene('old'), '2026-12-31 00:00:00')
    expect(ids()).toEqual(['first'])
    expect(uploads).toEqual([['first']])
  })
})
