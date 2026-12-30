import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RoomDurableObject } from '../../../../worker/src/RoomDurableObject.ts'

const HOUR = 3600 * 1000

function createStorage() {
  const map = new Map()
  return {
    map,
    get: async (key) => (Array.isArray(key)
      ? new Map(key.filter((k) => map.has(k)).map((k) => [k, structuredClone(map.get(k))]))
      : structuredClone(map.get(key))),
    put: async (key, value) => {
      const entries = typeof key === 'string' ? { [key]: value } : key
      for (const [k, v] of Object.entries(entries)) map.set(k, structuredClone(v))
    },
    delete: async (keys) => { for (const k of [keys].flat()) map.delete(k) },
    list: async ({ prefix }) => new Map([...map].filter(([k]) => k.startsWith(prefix))),
    setAlarm: () => {},
  }
}

class Socket {
  sent = []
  accept() {}
  send(data) { this.sent.push(JSON.parse(data)) }
  close() {}
  serializeAttachment(value) { this.attachment = value }
  deserializeAttachment() { return this.attachment }
}

let storage, kv, room, lastServer

// `evict` builds a new object over the same storage, like a real restart.
async function evict() {
  let ready
  room = new RoomDurableObject({
    storage,
    blockConcurrencyWhile: (fn) => { ready = fn() },
    getWebSockets: () => [],
    acceptWebSocket: () => {},
  }, {
    APP_ORIGIN: 'https://app.test',
    ROOM_TTL_HOURS: '3',
    KV: { get: async (key) => kv.get(key) ?? null, put: async (key, value) => { kv.set(key, value) } },
    DB: { prepare: () => ({ bind: () => ({ run: async () => {}, first: async () => ({ tier: 'pro' }) }) }) },
  })
  await ready
}

async function join(params) {
  const query = new URLSearchParams({ clientId: 'tab', ...params })
  await room.fetch({
    method: 'GET',
    url: `https://rooms.test/room/ws1?${query}`,
    headers: new Headers({ Upgrade: 'websocket', Origin: 'http://localhost:3000' }),
  })
  return { socket: lastServer, first: lastServer.sent[0] }
}

const owner = { authToken: 'owner-token' }

async function expire() {
  vi.setSystemTime(Date.now() + 3 * HOUR + 1000)
  await room.alarm()
  kv.delete('user-rooms:owner') // its TTL equals the room's
}

const sendOp = (socket, clientSeq) => room.webSocketMessage(socket, JSON.stringify({
  type: 'op', v: 2, clientSeq, baseSeq: 0, payload: 'x',
}))

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') })
  vi.stubGlobal('Response', class { constructor(_body, init) { Object.assign(this, init) } })
  vi.stubGlobal('WebSocketPair', class {
    constructor() { this[0] = new Socket(); this[1] = lastServer = new Socket() }
  })
  storage = createStorage()
  kv = new Map([
    ['session:owner-token', { userId: 'owner', displayName: 'Owner' }],
    ['session:other-token', { userId: 'other', displayName: 'Other' }],
  ])
  await evict()
  return () => { vi.useRealTimers(); vi.unstubAllGlobals() }
})

describe('restarting an expired room (#380)', () => {
  it.each([['while still loaded', async () => {}], ['after eviction', evict]])('gives the owner a new session %s', async (_name, between) => {
    const before = (await join(owner)).first
    await expire()
    await between()
    const after = (await join(owner)).first

    expect(after).toMatchObject({ type: 'room-info', isAdmin: true, adminUserId: 'owner', maxUsers: 5 })
    expect(Date.parse(after.expiresAt)).toBe(Date.now() + 3 * HOUR)
    expect(after.inviteToken).not.toBe(before.inviteToken)
    expect(after.adminToken).not.toBe(before.adminToken)
    expect(kv.get('user-rooms:owner')).toBe('ws1')
  })

  it('accepts the admin token when the owner is not signed in, and keeps their plan', async () => {
    const { adminToken } = (await join(owner)).first
    await expire()
    const after = (await join({ userId: 'anyone', adminToken })).first
    expect(after).toMatchObject({ type: 'room-info', isAdmin: true, adminUserId: 'owner', maxUsers: 5 })
  })

  it('refuses everyone else, including a claimed owner id and the old invite', async () => {
    const { inviteToken } = (await join(owner)).first
    await expire()
    for (const params of [{ authToken: 'other-token' }, { userId: 'owner' }, { userId: 'guest', invite: inviteToken }]) {
      expect((await join(params)).first).toMatchObject({ type: 'error', code: 'ROOM_EXPIRED' })
    }
    await join(owner)
    expect((await join({ userId: 'guest', clientId: 'g', invite: inviteToken })).first)
      .toMatchObject({ type: 'error', code: 'INVALID_INVITE' })
  })

  it('drops the old op log and accepts ops counted from 1 again', async () => {
    const first = await join(owner)
    await sendOp(first.socket, 1)
    await sendOp(first.socket, 2)
    await expire()
    const { socket, first: info } = await join(owner)
    expect(info).toMatchObject({ seq: 2, logFloor: 2 })
    expect([...storage.map.keys()].filter((key) => /^(log|cseq):/.test(key))).toEqual([])

    await sendOp(socket, 1)
    expect(socket.sent.at(-1)).toEqual({ type: 'ack', clientSeq: 1, serverSeq: 3 })
  })

  it('still enforces one live room, without using up the admin token', async () => {
    const { adminToken } = (await join(owner)).first
    await expire()
    kv.set('user-rooms:owner', 'ws2')
    expect((await join(owner)).first).toMatchObject({ type: 'error', code: 'ROOM_LIMIT_REACHED' })
    kv.delete('user-rooms:owner')
    expect((await join({ userId: 'anyone', adminToken })).first.type).toBe('room-info')
  })
})
