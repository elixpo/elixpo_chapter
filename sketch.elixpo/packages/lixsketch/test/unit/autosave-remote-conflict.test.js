import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Runs the real useAutoSave hook and local scene store against an in-memory
// cloud that enforces expectedRevision (409 REVISION_CONFLICT).
const h = vi.hoisted(() => ({ cleanups: [], ui: {}, toasts: [] }))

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
vi.mock('@/utils/toast', () => ({ showToast: (msg) => { h.toasts.push(msg) } }))
vi.mock('@/utils/encryption', () => ({
  generateKey: async () => 'key',
  encrypt: async (json) => json,
  decrypt: async (data) => data,
}))

const SESSION = 'session'
const META_KEY = `lixsketch-autosave-meta-${SESSION}`
const SCENE_KEY = `lixsketch-autosave-${SESSION}`

const makeScene = (...ids) => ({ format: 'lixsketch', shapes: ids.map((shapeID) => ({ shapeID })) })
const shapeIds = () => window.shapes.map((s) => s.shapeID)
const cloudIds = () => (cloud ? JSON.parse(cloud.encryptedData).shapes.map((s) => s.shapeID) : null)
const readMeta = () => JSON.parse(storage.get(META_KEY) || '{}')

let storage, cloud, clock, listeners, mutate, mod, loadUnavailable, uploadExpectedRevisions, conflictEvents

function writeCloud(ids, updatedAt) {
  const revision = (cloud?.revision || 0) + 1
  const ts = updatedAt || new Date(clock).toISOString().replace('T', ' ').slice(0, 19)
  cloud = {
    encryptedData: JSON.stringify(makeScene(...ids)),
    revision,
    updatedAt: ts,
    workspaceName: 'Test',
  }
  clock += 10_000
}

function closePage() {
  for (const cleanup of h.cleanups.splice(0)) cleanup?.()
}

async function openPage() {
  closePage()
  await vi.advanceTimersByTimeAsync(0)
  vi.resetModules()
  listeners = {}
  mutate = null
  const eventTarget = () => ({
    addEventListener: (name, fn) => { listeners[name] = [...(listeners[name] || []), fn] },
    removeEventListener: (name, fn) => { listeners[name] = (listeners[name] || []).filter((f) => f !== fn) },
  })
  vi.stubGlobal('document', { visibilityState: 'visible', getElementById: () => null, ...eventTarget() })
  vi.stubGlobal('window', {
    location: { hostname: 'localhost' },
    shapes: [],
    svg: eventTarget(),
    dispatchEvent: (ev) => {
      if (ev?.type === 'lix-remote-scene-conflict') conflictEvents.push(ev.detail)
    },
    __sessionID: SESSION,
    __sketchInteractionReady: true,
    __sceneSerializer: {
      save: () => ({ format: 'lixsketch', shapes: [...window.shapes] }),
      load: (data) => { window.shapes = data.shapes.map((s) => ({ ...s })) },
    },
    ...eventTarget(),
  })
  mod = await import('../../../../src/hooks/useAutoSave.js')
  mod.default()
  await vi.advanceTimersByTimeAsync(1500)
}

async function draw(shapeID) {
  window.shapes.push({ shapeID })
  mutate?.([{ type: 'attributes', target: { closest: () => null } }])
  await vi.advanceTimersByTimeAsync(3000)
}

async function hideTab() {
  document.visibilityState = 'hidden'
  for (const fn of [...(listeners.visibilitychange || [])]) fn()
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2027-01-01T12:00:00Z'))
  clock = Date.parse('2027-01-01T12:00:00Z')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  storage = new Map()
  cloud = null
  loadUnavailable = false
  uploadExpectedRevisions = []
  conflictEvents = []
  h.toasts = []
  h.ui = {
    workspaceName: 'Test',
    saveStatus: 'idle',
    sceneConflict: null,
    setWorkspaceName: (name) => { h.ui.workspaceName = name },
    setSaveStatus: (status) => { h.ui.saveStatus = status },
    setSceneConflict: (conflict) => { h.ui.sceneConflict = conflict },
    setCanvasLoading: () => {},
    loadEncryptionKeyForSession: () => 'key',
    setSessionEncryptionKey: () => {},
  }
  vi.stubGlobal('localStorage', {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => { storage.set(key, String(value)) },
    removeItem: (key) => { storage.delete(key) },
    key: (i) => [...storage.keys()][i] ?? null,
    get length() { return storage.size },
  })
  vi.stubGlobal('CustomEvent', class {
    constructor(type, init) {
      this.type = type
      this.detail = init?.detail
    }
  })
  vi.stubGlobal('requestAnimationFrame', () => 0)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.stubGlobal('MutationObserver', class {
    constructor(callback) { mutate = callback }
    observe() {}
    disconnect() {}
    takeRecords() { return [] }
  })
  vi.stubGlobal('fetch', async (url, options) => {
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body })
    if (options?.method === 'POST') {
      const body = JSON.parse(options.body)
      uploadExpectedRevisions.push(body.expectedRevision)
      const currentRevision = cloud?.revision || 0
      if (Number.isInteger(body.expectedRevision) && body.expectedRevision !== currentRevision) {
        return json(409, {
          error: 'REVISION_CONFLICT',
          expectedRevision: body.expectedRevision,
          currentRevision,
        })
      }
      const nextIds = JSON.parse(body.encryptedData).shapes.map((s) => s.shapeID)
      writeCloud(nextIds)
      return json(200, { revision: cloud.revision })
    }
    if (loadUnavailable) return json(503, { error: 'unavailable' })
    if (!cloud) return json(200, { missing: true })
    if (url.includes('meta=1')) {
      return json(200, { revision: cloud.revision, updatedAt: cloud.updatedAt })
    }
    return json(200, cloud)
  })
})

afterEach(async () => {
  closePage()
  await vi.advanceTimersByTimeAsync(0)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('remote scene conflicts across reloads (#525)', () => {
  it('preserves the other device copy after a 409 conflict and reload', async () => {
    writeCloud(['rect-1'])
    await openPage()
    expect(shapeIds()).toEqual(['rect-1'])
    expect(readMeta().baseRevision).toBe(1)

    // Device B saves circle as revision 2 while A is offline.
    writeCloud(['rect-1', 'circle-b'])
    await draw('rect-a')
    expect(await mod.triggerCloudSync()).toBe(false)
    expect(mod.getSceneConflict()).toMatchObject({ currentRevision: 2, localRevision: 1 })
    expect(readMeta().baseRevision).toBe(1)
    expect(readMeta().unsynced).toBe(true)

    // Reload A and wait past periodic cloud sync + tab hide + manual sync.
    await openPage()
    await vi.advanceTimersByTimeAsync(6 * 60_000)
    await hideTab()
    expect(await mod.triggerCloudSync()).toBe(false)

    expect(cloudIds()).toEqual(['rect-1', 'circle-b'])
    expect(cloud.revision).toBe(2)
    expect(shapeIds()).toEqual(['rect-1', 'rect-a'])
    expect(mod.getSceneConflict()).toMatchObject({ currentRevision: 2, localRevision: 1 })
    expect(h.ui.sceneConflict).toMatchObject({ sessionId: SESSION, currentRevision: 2, localRevision: 1 })
    expect(h.ui.saveStatus).toBe('failed')
    expect(conflictEvents.length).toBeGreaterThanOrEqual(2)
  })

  it('detects conflict during remote polling and preserves it across reload', async () => {
    writeCloud(['rect-1'])
    await openPage()
    await draw('rect-a')
    expect(h.ui.saveStatus).toBe('local')

    writeCloud(['rect-1', 'circle-b'])
    await vi.advanceTimersByTimeAsync(4500)

    expect(mod.getSceneConflict()).toMatchObject({ currentRevision: 2, localRevision: 1 })
    expect(h.ui.saveStatus).toBe('failed')
    expect(cloudIds()).toEqual(['rect-1', 'circle-b'])
    expect(await mod.triggerCloudSync()).toBe(false)

    await openPage()
    expect(shapeIds()).toEqual(['rect-1', 'rect-a'])
    expect(cloudIds()).toEqual(['rect-1', 'circle-b'])
    expect(mod.getSceneConflict()).toMatchObject({ currentRevision: 2, localRevision: 1 })
    expect(h.ui.saveStatus).toBe('failed')
  })

  it('loadCloudSceneVersion adopts the remote copy and clears the conflict across reload', async () => {
    writeCloud(['rect-1'])
    await openPage()
    writeCloud(['rect-1', 'circle-b'])
    await draw('rect-a')
    expect(await mod.triggerCloudSync()).toBe(false)

    await mod.loadCloudSceneVersion()
    expect(shapeIds()).toEqual(['rect-1', 'circle-b'])
    expect(mod.getSceneConflict()).toBeNull()
    expect(h.ui.sceneConflict).toBeNull()
    expect(h.ui.saveStatus).toBe('cloud')
    expect(readMeta().baseRevision).toBe(2)
    expect(readMeta().unsynced).toBe(false)

    const uploadsBeforeReload = uploadExpectedRevisions.length
    await openPage()
    expect(shapeIds()).toEqual(['rect-1', 'circle-b'])
    expect(mod.getSceneConflict()).toBeNull()
    expect(h.ui.saveStatus).toBe('cloud')
    expect(uploadExpectedRevisions.length).toBe(uploadsBeforeReload)
  })

  it('keepLocalSceneVersion uploads against currentRevision and clears the conflict', async () => {
    writeCloud(['rect-1'])
    await openPage()
    writeCloud(['rect-1', 'circle-b'])
    await draw('rect-a')
    expect(await mod.triggerCloudSync()).toBe(false)

    expect(await mod.keepLocalSceneVersion()).toBe(true)
    expect(uploadExpectedRevisions.at(-1)).toBe(2)
    expect(cloudIds()).toEqual(['rect-1', 'rect-a'])
    expect(cloud.revision).toBe(3)
    expect(mod.getSceneConflict()).toBeNull()
    expect(h.ui.sceneConflict).toBeNull()
    expect(h.ui.saveStatus).toBe('cloud')
    expect(readMeta().baseRevision).toBe(3)
    expect(readMeta().unsynced).toBe(false)

    await openPage()
    expect(shapeIds()).toEqual(['rect-1', 'rect-a'])
    expect(mod.getSceneConflict()).toBeNull()
  })

  it('keepLocalSceneVersion fails safely if the cloud moved ahead again', async () => {
    writeCloud(['rect-1'])
    await openPage()
    writeCloud(['rect-1', 'circle-b'])
    await draw('rect-a')
    expect(await mod.triggerCloudSync()).toBe(false)

    // Device C saves revision 3 before the user confirms overwriting rev 2.
    writeCloud(['rect-1', 'triangle-c'])
    expect(await mod.keepLocalSceneVersion()).toBe(false)

    expect(cloudIds()).toEqual(['rect-1', 'triangle-c'])
    expect(cloud.revision).toBe(3)
    expect(mod.getSceneConflict()).toMatchObject({ currentRevision: 3, localRevision: 1 })
    expect(readMeta().baseRevision).toBe(1)
    expect(readMeta().unsynced).toBe(true)
  })

  it('fast-forwards clean local copy to newer revision even if local clock is ahead', async () => {
    writeCloud(['rect-1'], '2027-01-01 11:00:00')
    await openPage()
    // Seed a local cache with baseRevision 1, unsynced false, and a future savedAt.
    storage.set(SCENE_KEY, JSON.stringify(makeScene('rect-1')))
    storage.set(META_KEY, JSON.stringify({
      workspaceName: 'Test',
      savedAt: Date.parse('2027-01-01T15:00:00Z'),
      shapeCount: 1,
      baseRevision: 1,
      unsynced: false,
    }))

    writeCloud(['rect-1', 'circle-b'], '2027-01-01 11:05:00')
    await openPage()

    expect(shapeIds()).toEqual(['rect-1', 'circle-b'])
    expect(mod.getSceneConflict()).toBeNull()
    expect(h.ui.saveStatus).toBe('cloud')
    expect(uploadExpectedRevisions).toEqual([])
  })

  it('uploads offline local edit cleanly when cloud revision has not moved', async () => {
    writeCloud(['rect-1'])
    await openPage()
    await draw('rect-a')
    expect(readMeta().baseRevision).toBe(1)
    expect(readMeta().unsynced).toBe(true)

    await openPage()
    expect(cloudIds()).toEqual(['rect-1', 'rect-a'])
    expect(cloud.revision).toBe(2)
    expect(mod.getSceneConflict()).toBeNull()
    expect(h.ui.saveStatus).toBe('cloud')
  })

  it('keeps baseRevision across an offline reload so the next save hits 409', async () => {
    writeCloud(['rect-1'])
    await openPage()
    await draw('rect-a')
    writeCloud(['rect-1', 'circle-b'])

    // Reload while cloud is unreachable.
    loadUnavailable = true
    await openPage()
    expect(shapeIds()).toEqual(['rect-1', 'rect-a'])

    // Cloud comes back at rev 2; A's save must send expectedRevision: 1 and hit 409.
    loadUnavailable = false
    expect(await mod.triggerCloudSync()).toBe(false)
    expect(uploadExpectedRevisions.at(-1)).toBe(1)
    expect(cloudIds()).toEqual(['rect-1', 'circle-b'])
    expect(mod.getSceneConflict()).toMatchObject({ currentRevision: 2, localRevision: 1 })
  })

  it('wires SceneConflictBanner into the canvas page with alert role and version buttons', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
    const banner = fs.readFileSync(path.join(repoRoot, 'src/components/canvas/SceneConflictBanner.jsx'), 'utf8')
    const page = fs.readFileSync(path.join(repoRoot, 'src/app/c/[sessionId]/page.jsx'), 'utf8')

    expect(banner).toContain('role="alert"')
    expect(banner).toContain('Load other version')
    expect(banner).toContain('Keep this version')
    expect(banner).toContain('loadCloudSceneVersion')
    expect(banner).toContain('keepLocalSceneVersion')
    expect(page).toContain("import SceneConflictBanner from '@/components/canvas/SceneConflictBanner'")
    expect(page).toContain('<SceneConflictBanner />')
  })
})
