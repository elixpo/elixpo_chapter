import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Runs the real docs autosave hook against an in-memory cloud that follows the
// worker's rule: reject a save when another client wrote a newer version.
const h = vi.hoisted(() => ({ cleanups: [], states: [], key: 'key' }))

vi.mock('react', () => ({
  useCallback: (fn) => fn,
  useEffect: (effect) => { h.cleanups.push(effect()) },
  useState: (initial) => {
    const cell = { value: initial }
    h.states.push(cell)
    return [initial, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
}))
vi.mock('@/store/useUIStore', () => ({ default: { getState: () => ({ loadEncryptionKeyForSession: () => h.key }) } }))
vi.mock('@/store/useSketchStore', () => {
  const state = { layoutMode: 'split', setLayoutMode: () => {} }
  return { default: Object.assign((select) => select(state), { getState: () => state }) }
})
vi.mock('@/store/useAuthStore', () => ({ WORKER_URL: 'https://worker.test', default: { getState: () => ({ isAuthenticated: false }) } }))
vi.mock('@/hooks/useSessionID', () => ({ getSessionID: () => 'session' }))
vi.mock('@/hooks/useGuestProfile', () => ({ useProfileStore: { getState: () => ({ profile: { id: 'guest-1' } }) } }))
vi.mock('@/utils/encryption', () => ({ generateKey: async () => 'key', encrypt: async (json) => json, decrypt: async (data) => data }))

const doc = (text) => [{ type: 'paragraph', content: text }]
let storage, cloud, clock, module

const write = (text, clientId) => { cloud = { encryptedData: JSON.stringify(doc(text)), updatedAt: `2026-01-01 00:00:${String(++clock).padStart(2, '0')}`, clientId } }
const cloudText = () => JSON.parse(cloud.encryptedData)[0].content
const reply = (status, body) => ({ ok: status === 200, status, json: async () => body })

/** A fresh page: new module state, same localStorage. */
async function openPage() {
  vi.resetModules()
  h.states.length = 0
  window.__lixDocClientId = null
  module = await import('../../../../src/hooks/useDocAutoSave.js')
  module.default(true)
  await vi.advanceTimersByTimeAsync(0)
  const [content, ready, conflict] = h.states
  return { text: () => content.value?.[0].content, ready: () => ready.value, conflict: () => conflict.value }
}
const type = async (text) => { module.triggerDocSync(doc(text)); await vi.advanceTimersByTimeAsync(2000) }
const closePage = () => { for (const cleanup of h.cleanups.splice(0)) cleanup?.() }

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  storage = new Map()
  cloud = null
  clock = 0
  h.key = 'key'
  const events = { addEventListener: () => {}, removeEventListener: () => {} }
  vi.stubGlobal('window', { ...events, __sessionID: 'session' })
  vi.stubGlobal('document', { ...events, visibilityState: 'visible' })
  vi.stubGlobal('localStorage', { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value) } })
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (url.includes('/load')) return reply(200, cloud || { encryptedData: null })
    const body = JSON.parse(init.body)
    if (cloud && body.lastSeenUpdatedAt && cloud.updatedAt > body.lastSeenUpdatedAt && cloud.clientId !== body.clientId) {
      return reply(409, { serverUpdatedAt: cloud.updatedAt })
    }
    write(JSON.parse(body.encryptedData)[0].content, body.clientId)
    return reply(200, { updatedAt: cloud.updatedAt })
  }))
})
afterEach(() => { closePage(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('unsynced doc edits (#444)', () => {
  it('survive a reload after the save limit is reached, and are then synced', async () => {
    await openPage()
    for (let i = 1; i <= 6; i += 1) await type(`note ${i}`)
    expect(cloudText()).toBe('note 4')
    closePage()

    const page = await openPage()
    expect(page.text()).toBe('note 6')
    expect(page.conflict()).toBeNull()
    expect(cloudText()).toBe('note 6')
  })

  it('still loads a newer cloud copy when everything local was synced', async () => {
    await openPage()
    await type('mine')
    closePage()
    write('from another device', 'other')
    expect((await openPage()).text()).toBe('from another device')
  })

  it('asks on reload when both copies changed', async () => {
    await openPage()
    for (let i = 1; i <= 5; i += 1) await type(`note ${i}`)
    closePage()
    write('from another device', 'other')

    const page = await openPage()
    await vi.advanceTimersByTimeAsync(65_000)
    expect(page.text()).toBe('note 5')
    expect(page.conflict()).toBe(cloud.updatedAt)
    expect(cloudText()).toBe('from another device')
  })
})

describe('doc conflicts (#445)', () => {
  let page
  beforeEach(async () => {
    page = await openPage()
    await type('mine')
    write('theirs', 'other')
    await type('mine, edited')
  })

  it('reports the conflict and stops autosaving', async () => {
    expect(page.conflict()).toBe(cloud.updatedAt)
    await vi.advanceTimersByTimeAsync(95_000)
    await type('mine, edited again')
    expect(cloudText()).toBe('theirs')
  })

  it('still detects the conflict after a reload', async () => {
    closePage()
    page = await openPage()
    expect(page.text()).toBe('mine, edited')
    expect(page.conflict()).toBe(cloud.updatedAt)
  })

  it('saves this version when the user keeps it', async () => {
    expect(await module.keepLocalDocVersion()).toBe(true)
    expect(cloudText()).toBe('mine, edited')
    expect(page.conflict()).toBeNull()
  })

  it('loads the other version when the user picks it', async () => {
    expect(await module.loadCloudDocVersion()).toEqual(doc('theirs'))
    expect(page.conflict()).toBeNull()
    await vi.advanceTimersByTimeAsync(35_000)
    expect(cloudText()).toBe('theirs')
    closePage()
    expect((await openPage()).text()).toBe('theirs')
  })
})
