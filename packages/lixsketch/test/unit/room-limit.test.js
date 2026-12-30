import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RoomDurableObject } from '../../../../worker/src/RoomDurableObject.ts'

const HOUR = 3600 * 1000

let kv, dbWrites, rooms, lastServer

class Socket {
  sent = []
  accept() {}
  send(data) { this.sent.push(JSON.parse(data)) }
  close() {}
  serializeAttachment() {}
}

// Entries disappear after their TTL, as in Workers KV.
const KV = {
  get: async (key) => {
    const entry = kv.get(key)
    return entry && entry.expires > Date.now() ? entry.value : null
  },
  put: async (key, value, { expirationTtl = Infinity } = {}) => {
    kv.set(key, { value, expires: Date.now() + expirationTtl * 1000 })
  },
}

async function getRoom(id) {
  if (rooms.has(id)) return rooms.get(id)
  const map = new Map()
  const storage = {
    map,
    get: async (key) => (Array.isArray(key)
      ? new Map(key.filter((k) => map.has(k)).map((k) => [k, map.get(k)]))
      : structuredClone(map.get(key))),
    put: async (key, value) => { map.set(key, structuredClone(value)) },
    setAlarm: () => { storage.alarm = true },
  }
  let ready
  const room = new RoomDurableObject({
    storage,
    blockConcurrencyWhile: (fn) => { ready = fn() },
    getWebSockets: () => [],
    acceptWebSocket: () => {},
  }, {
    APP_ORIGIN: 'https://app.test',
    ROOM_TTL_HOURS: '3',
    KV,
    DB: {
      prepare: (sql) => ({
        bind: () => ({
          run: async () => { dbWrites.push(sql) },
          first: async () => ({ tier: 'free' }),
        }),
      }),
    },
  })
  await ready
  rooms.set(id, { room, storage })
  return rooms.get(id)
}

async function join(id, params) {
  const { room } = await getRoom(id)
  const query = new URLSearchParams({ clientId: 'tab', ...params })
  await room.fetch({
    method: 'GET',
    url: `https://rooms.test/room/${id}?${query}`,
    headers: new Headers({ Upgrade: 'websocket', Origin: 'http://localhost:3000', 'CF-Connecting-IP': '1.2.3.4' }),
  })
  return lastServer.sent[0]
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') })
  vi.stubGlobal('Response', class { constructor(_body, init) { Object.assign(this, init) } })
  vi.stubGlobal('WebSocketPair', class {
    constructor() { this[0] = new Socket(); this[1] = lastServer = new Socket() }
  })
  kv = new Map()
  dbWrites = []
  rooms = new Map()
  await KV.put('session:owner-token', { userId: 'owner', displayName: 'Owner' })
  return () => { vi.useRealTimers(); vi.unstubAllGlobals() }
})

describe.each([
  ['signed in', { authToken: 'owner-token' }],
  ['guest', { userId: 'guest-1' }],
])('one-room limit, %s (#381)', (_name, user) => {
  it('refuses a second room while the first is live, however often it is tried', async () => {
    expect((await join('A', user)).type).toBe('room-info')
    for (let i = 0; i < 3; i++) {
      expect(await join('B', user)).toMatchObject({ type: 'error', code: 'ROOM_LIMIT_REACHED' })
    }
  })

  it('starts the refused room normally once the first has expired', async () => {
    await join('A', user)
    await join('B', user)
    vi.setSystemTime(Date.now() + 3 * HOUR + 1000)
    expect(await join('B', user)).toMatchObject({ type: 'room-info', isAdmin: true })
    expect(await join('C', user)).toMatchObject({ code: 'ROOM_LIMIT_REACHED' })
  })

  it('leaves nothing behind for a refused room', async () => {
    await join('A', user)
    dbWrites = []
    await join('B', user)
    const { storage } = await getRoom('B')
    expect(storage.map.size).toBe(0)
    expect(storage.alarm).toBeUndefined()
    expect(kv.has('room:B:state')).toBe(false)
    expect(dbWrites).toEqual([])
  })
})

describe('joining a room that already has an owner', () => {
  it('is not blocked by a live room of your own', async () => {
    const { inviteToken } = await join('A', { authToken: 'owner-token' })
    await join('G', { userId: 'guest-1' })
    expect(await join('A', { userId: 'guest-1', clientId: 'g', invite: inviteToken }))
      .toMatchObject({ type: 'room-info', isAdmin: false })
  })
})

it('a refused room from before owners were stored is not claimed or expired', async () => {
  const user = { authToken: 'owner-token' }
  await join('A', user)
  const { storage } = await getRoom('B')
  const legacy = { ownerId: null, status: 'active', expiresAt: new Date(Date.now() + 9 * HOUR).toISOString() }
  storage.map.set('roomState', legacy)
  expect(await join('B', user)).toMatchObject({ code: 'ROOM_LIMIT_REACHED' })
  expect(storage.map.get('roomState')).toEqual(legacy)
})
