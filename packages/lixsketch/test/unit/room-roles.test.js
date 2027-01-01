import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RoomDurableObject } from '../../../../worker/src/RoomDurableObject.ts'

// GHSA-3j43-x4cx-96x4: guests could pick any user ID (and so any role), and
// anyone could push a full-scene sync-response to other members.

let kv, room, lastServer

class Socket {
  sent = []
  accept() {}
  send(data) { this.sent.push(JSON.parse(data)) }
  close() {}
  serializeAttachment() {}
  deserializeAttachment() { return null }
}

const KV = {
  get: async (key, type) => {
    const value = kv.get(key)
    return value === undefined ? null : (type === 'json' ? structuredClone(value) : value)
  },
  put: async (key, value) => { kv.set(key, value) },
  delete: async (key) => { kv.delete(key) },
}

async function makeRoom() {
  const map = new Map()
  const storage = {
    get: async (key) => (Array.isArray(key)
      ? new Map(key.filter((k) => map.has(k)).map((k) => [k, map.get(k)]))
      : structuredClone(map.get(key))),
    put: async (key, value) => {
      if (typeof key === 'object') for (const [k, v] of Object.entries(key)) map.set(k, structuredClone(v))
      else map.set(key, structuredClone(value))
    },
    delete: async () => {},
    list: async () => new Map(),
    setAlarm: () => {},
  }
  let ready
  const instance = new RoomDurableObject({
    storage,
    blockConcurrencyWhile: (fn) => { ready = fn() },
    getWebSockets: () => [],
    acceptWebSocket: () => {},
  }, {
    APP_ORIGIN: 'https://app.test',
    ROOM_TTL_HOURS: '3',
    KV,
    DB: {
      prepare: () => ({
        bind: () => ({ run: async () => {}, first: async () => ({ tier: 'pro' }) }),
      }),
    },
  })
  await ready
  return instance
}

async function join(params) {
  const query = new URLSearchParams({ clientId: crypto.randomUUID(), ...params })
  await room.fetch({
    method: 'GET',
    url: `https://rooms.test/room/R?${query}`,
    headers: new Headers({ Upgrade: 'websocket', Origin: 'http://localhost:3000', 'CF-Connecting-IP': '1.2.3.4' }),
  })
  return { ws: lastServer, info: lastServer.sent[0] }
}

const send = (ws, msg) => room.webSocketMessage(ws, JSON.stringify(msg))
const me = (info) => info.users.find((u) => u.connectionId === info.connectionId)
const key = (c) => c.repeat(64)

let admin, invite

beforeEach(async () => {
  vi.stubGlobal('Response', class { constructor(_body, init) { Object.assign(this, init) } })
  vi.stubGlobal('WebSocketPair', class {
    constructor() { this[0] = new Socket(); this[1] = lastServer = new Socket() }
  })
  kv = new Map()
  kv.set('session:owner-token', { userId: 'owner', displayName: 'Owner' })
  room = await makeRoom()
  admin = await join({ authToken: 'owner-token' })
  invite = admin.info.inviteToken
  return () => vi.unstubAllGlobals()
})

describe('guest identity', () => {
  it('ignores a userId chosen by the client', async () => {
    const { info } = await join({ invite, userId: 'owner', guestKey: key('a') })
    expect(me(info).userId).not.toBe('owner')
    expect(me(info).userId).toMatch(/^guest-[0-9a-f]{24}$/)
    expect(info.isAdmin).toBe(false)
  })

  it('keeps the same ID for the same browser key and a different one otherwise', async () => {
    const a1 = me((await join({ invite, guestKey: key('a') })).info).userId
    const a2 = me((await join({ invite, guestKey: key('a') })).info).userId
    const b = me((await join({ invite, guestKey: key('b') })).info).userId
    const none = me((await join({ invite })).info).userId
    expect(a1).toBe(a2)
    expect(b).not.toBe(a1)
    expect(none).not.toBe(a1)
  })

  it('cannot take over another guest\'s ID or role', async () => {
    const editor = await join({ invite, guestKey: key('e') })
    const editorId = me(editor.info).userId
    const viewer = await join({ invite, guestKey: key('v') })
    await send(admin.ws, { type: 'access-update', userId: me(viewer.info).userId, role: 'viewer' })
    const spoof = await join({ invite, guestKey: key('v'), userId: editorId })
    expect(me(spoof.info)).toMatchObject({ role: 'viewer' })
    expect(me(spoof.info).userId).not.toBe(editorId)
  })
})

describe('roles of invited people', () => {
  it('a demoted guest stays a viewer after reconnecting', async () => {
    const guest = await join({ invite, guestKey: key('g') })
    await send(admin.ws, { type: 'access-update', connectionId: guest.info.connectionId, role: 'viewer' })
    const again = await join({ invite, guestKey: key('g') })
    expect(again.info.role).toBe('viewer')
  })

  it('new people get the room default role, which only the admin can change', async () => {
    // Each probe leaves again so the room never fills up.
    const probe = async (params) => {
      const { ws, info } = await join(params)
      await room.webSocketClose(ws)
      return info
    }
    expect(await probe({ invite, guestKey: key('1') })).toMatchObject({ role: 'editor', defaultRole: 'editor' })
    const editor = await join({ invite, guestKey: key('2') })
    await send(editor.ws, { type: 'sharing-update', defaultRole: 'viewer' })
    expect(editor.ws.sent.at(-1)).toMatchObject({ type: 'error', code: 'NOT_AUTHORIZED' })

    await send(admin.ws, { type: 'sharing-update', defaultRole: 'viewer' })
    expect(admin.ws.sent.at(-1)).toMatchObject({ type: 'room-settings', defaultRole: 'viewer', sharingEnabled: true })
    // A fresh browser identity no longer resets the role to editor.
    expect((await probe({ invite, guestKey: key('3') })).role).toBe('viewer')
    expect((await probe({ invite })).role).toBe('viewer')
    // An explicit grant still wins, and the admin stays an editor.
    await send(admin.ws, { type: 'access-update', connectionId: editor.info.connectionId, role: 'editor' })
    expect((await probe({ invite, guestKey: key('2') })).role).toBe('editor')
    expect((await probe({ authToken: 'owner-token' })).role).toBe('editor')
  })

  it('a viewer cannot send ops', async () => {
    await send(admin.ws, { type: 'sharing-update', defaultRole: 'viewer' })
    const viewer = await join({ invite, guestKey: key('v') })
    await send(viewer.ws, { type: 'op', clientSeq: 1, payload: 'x' })
    expect(viewer.ws.sent.at(-1)).toMatchObject({ type: 'error' })
  })
})

describe('sync-response', () => {
  async function setup() {
    const viewer = await join({ invite, guestKey: key('v') })
    await send(admin.ws, { type: 'access-update', connectionId: viewer.info.connectionId, role: 'viewer' })
    const newcomer = await join({ invite, guestKey: key('n') })
    return { viewer, newcomer }
  }
  const responses = (ws) => ws.sent.filter((m) => m.type === 'sync-response')

  it('is refused from a viewer, even with a matching target', async () => {
    const { viewer, newcomer } = await setup()
    await send(newcomer.ws, { type: 'sync-request', lastServerSeq: 0 })
    expect(viewer.ws.sent.some((m) => m.type === 'sync-needed')).toBe(false)
    await send(viewer.ws, { type: 'sync-response', targetConnectionId: newcomer.info.connectionId, payload: 'evil' })
    expect(viewer.ws.sent.at(-1)).toMatchObject({ type: 'error', code: 'NOT_AUTHORIZED' })
    expect(responses(newcomer.ws)).toEqual([])
  })

  it('is refused from an editor nobody asked', async () => {
    const { newcomer } = await setup()
    const editor = await join({ invite, guestKey: key('e') })
    await send(editor.ws, { type: 'sync-response', targetConnectionId: newcomer.info.connectionId, payload: 'evil' })
    expect(editor.ws.sent.at(-1)).toMatchObject({ type: 'error', code: 'NOT_AUTHORIZED' })
    expect(responses(newcomer.ws)).toEqual([])
  })

  it('relays the answer of the editor the room asked, once', async () => {
    const { newcomer } = await setup()
    await send(newcomer.ws, { type: 'sync-request', lastServerSeq: 0 })
    expect(admin.ws.sent.at(-1)).toMatchObject({ type: 'sync-needed', requestedBy: newcomer.info.connectionId })
    await send(admin.ws, { type: 'sync-response', targetConnectionId: newcomer.info.connectionId, payload: 'scene' })
    expect(responses(newcomer.ws)).toMatchObject([{ payload: 'scene' }])
    await send(admin.ws, { type: 'sync-response', targetConnectionId: newcomer.info.connectionId, payload: 'again' })
    expect(responses(newcomer.ws)).toHaveLength(1)
  })
})
