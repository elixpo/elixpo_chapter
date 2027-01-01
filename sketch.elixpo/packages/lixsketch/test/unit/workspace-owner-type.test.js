import { readFileSync, readdirSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ DB: null }))
vi.mock('@/lib/cloudflare', () => ({
  getCloudflareBindings: () => ({ DB: h.DB }),
  generateToken: () => Math.random().toString(36).slice(2),
}))
vi.mock('next/server', () => ({
  NextResponse: { json: (body, init) => new Response(JSON.stringify(body), init) },
}))

import worker from '../../../../worker/src/index.ts'
import { POST as nextSave } from '../../../../src/app/api/scenes/save/route.js'
import { DELETE as nextDelete } from '../../../../src/app/api/scenes/delete/route.js'
import { GET as nextList } from '../../../../src/app/api/scenes/list/route.js'

// getBuiltinModule because Vite does not know the prefix-only node:sqlite.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
const migrations = new URL('../../../../worker/migrations/', import.meta.url)

// Two signed-in users (bearer tokens the stub accounts server recognises)
// and two guest browsers, each with its own secret.
const TOKENS = { 'tok-u1': 'u1', 'tok-u2': 'u2' }
const SECRET_A = 'a'.repeat(64)
const SECRET_B = 'b'.repeat(64)
const asUser = (token) => ({ Authorization: `Bearer ${token}` })
const asGuest = (secret) => ({ 'X-Lixsketch-Guest-Secret': secret })

let db
const statement = (sql, args = []) => ({
  bind: (...values) => statement(sql, values),
  first: async () => db.prepare(sql).get(...args) ?? null,
  all: async () => ({ results: db.prepare(sql).all(...args) }),
  run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
})

beforeEach(() => {
  db = new DatabaseSync(':memory:')
  for (const file of readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(file, migrations), 'utf8'))
  }
  h.DB = {
    prepare: (sql) => statement(sql),
    batch: async (statements) => { for (const item of statements) await item.run() },
  }
  db.exec("INSERT INTO users (id, email, display_name, tier) VALUES ('u1', 'a@example.com', 'A', 'free'), ('u2', 'b@example.com', 'B', 'free')")
  // Stub accounts server: /api/auth/me answers only for known bearer tokens.
  vi.stubGlobal('fetch', async (url, init = {}) => {
    const auth = new Headers(init.headers).get('Authorization') || ''
    const id = TOKENS[auth.replace(/^Bearer /, '')]
    if (String(url).endsWith('/api/auth/me') && id) return new Response(JSON.stringify({ id }), { status: 200 })
    return new Response('{}', { status: 401 })
  })
})
afterEach(() => vi.unstubAllGlobals())

const env = { DB: h.DB, KV: { get: async () => null }, ELIXPO_AUTH_URL: 'https://accounts.test' }
const req = (path, { method = 'GET', body, headers = {} } = {}) => new Request(`https://x.test${path}`, {
  method,
  headers,
  ...(body ? { body: JSON.stringify(body) } : {}),
})
const workspace = (createdBy, sessionId = 'lx-1') => ({ sessionId, encryptedData: 'x', workspaceName: 'Mine', createdBy })

const BACKENDS = [
  ['worker', {
    save: (body, headers) => worker.fetch(req('/api/scenes/save', { method: 'POST', body, headers }), { ...env, DB: h.DB }),
    del: (body, headers) => worker.fetch(req('/api/scenes/delete', { method: 'DELETE', body, headers }), { ...env, DB: h.DB }),
    list: (query, headers) => worker.fetch(req(`/api/scenes/list?${query}`, { headers }), { ...env, DB: h.DB }),
  }],
  ['Next.js route', {
    save: (body, headers) => nextSave(req('/api/scenes/save', { method: 'POST', body, headers })),
    del: (body, headers) => nextDelete(req('/api/scenes/delete', { method: 'DELETE', body, headers })),
    list: (query, headers) => nextList(req(`/api/scenes/list?${query}`, { headers })),
  }],
]
const owner = () => db.prepare("SELECT created_by, owner_type FROM scenes WHERE session_id = 'lx-1'").get()

describe.each(BACKENDS)('workspace ownership through the %s (GHSA-3j43-x4cx-96x4)', (_name, api) => {
  it('lets the verified owner save and list, and ignores a spoofed createdBy', async () => {
    expect((await api.save(workspace('someone-else'), asUser('tok-u1'))).ok).toBe(true)
    expect(owner()).toEqual({ created_by: 'u1', owner_type: 'user' })
    expect((await api.save(workspace('u1'), asUser('tok-u1'))).ok).toBe(true)
    expect((await (await api.list('userId=u2', asUser('tok-u1'))).json()).count).toBe(1)
  })

  it('rejects requests that only name a user id', async () => {
    await api.save(workspace('u1'), asUser('tok-u1'))
    expect((await api.save(workspace('u1'))).status).toBe(401)
    expect((await api.list('userId=u1')).status).toBe(401)
    expect((await api.del({ sessionId: 'lx-1', createdBy: 'u1' })).status).toBe(401)
    expect(owner()).toEqual({ created_by: 'u1', owner_type: 'user' })
  })

  it('stops other users and guests from overwriting or deleting a workspace (#450 stays fixed)', async () => {
    await api.save(workspace('u1'), asUser('tok-u1'))
    expect((await api.save(workspace('u1'), asUser('tok-u2'))).status).toBe(403)
    expect((await api.save(workspace('guest-1'), asGuest(SECRET_A))).status).toBe(403)
    expect((await api.del({ sessionId: 'lx-1', createdBy: 'u1' }, asUser('tok-u2'))).status).toBe(403)
    expect(owner()).toEqual({ created_by: 'u1', owner_type: 'user' })
    expect((await (await api.list('', asUser('tok-u1'))).json()).count).toBe(1)
  })

  it('protects guest workspaces with the guest secret, not the shared guest id', async () => {
    expect((await api.save(workspace('guest-1'), asGuest(SECRET_A))).ok).toBe(true)
    // A room member knows guest-1 but not its secret.
    expect((await api.save(workspace('guest-1'), asGuest(SECRET_B))).status).toBe(403)
    expect((await api.del({ sessionId: 'lx-1', createdBy: 'guest-1' }, asGuest(SECRET_B))).status).toBe(403)
    expect((await (await api.list('guestId=guest-1', asGuest(SECRET_B))).json()).count).toBe(0)
    // A signed-in user cannot take it over either.
    expect((await api.save(workspace('guest-1'), asUser('tok-u1'))).status).toBe(403)
    // The real guest still can.
    expect((await api.save(workspace('guest-1'), asGuest(SECRET_A))).ok).toBe(true)
    expect((await (await api.list('guestId=guest-1', asGuest(SECRET_A))).json()).count).toBe(1)
    expect(owner()).toEqual({ created_by: 'guest-1', owner_type: 'guest' })
  })

  it('lets a legacy guest workspace be claimed once, then locks it to that secret', async () => {
    db.exec("INSERT INTO scenes (id, session_id, workspace_name, encrypted_data, permission, created_by, size_bytes, owner_type) VALUES ('s1', 'lx-1', 'Old', 'x', 'edit', 'guest-1', 1, 'guest')")
    expect((await (await api.list('guestId=guest-1', asGuest(SECRET_A))).json()).count).toBe(0)
    expect((await api.save(workspace('guest-1'), asGuest(SECRET_A))).ok).toBe(true)
    expect((await api.save(workspace('guest-1'), asGuest(SECRET_B))).status).toBe(403)
    expect((await (await api.list('guestId=guest-1', asGuest(SECRET_A))).json()).count).toBe(1)
  })

  it('deletes only for the owner, and no longer accepts a share token', async () => {
    const saved = await (await api.save(workspace('u1'), asUser('tok-u1'))).json()
    expect((await api.del({ sessionId: 'lx-1', token: saved.token })).status).toBe(401)
    expect(owner()).toBeTruthy()
    expect((await api.del({ sessionId: 'lx-1', createdBy: 'u1' }, asUser('tok-u1'))).ok).toBe(true)
    expect(owner()).toBeUndefined()
  })

  it('keeps share snapshots unowned, out of the profile list and immutable', async () => {
    const snap = { sessionId: 'snap-1234', encryptedData: 'x', workspaceName: 'Snap', permission: 'view' }
    expect((await api.save(snap, asUser('tok-u1'))).ok).toBe(true)
    expect(db.prepare("SELECT created_by FROM scenes WHERE session_id = 'snap-1234'").get().created_by).toBeNull()
    expect((await (await api.list('', asUser('tok-u1'))).json()).count).toBe(0)
    expect((await api.save(snap, asUser('tok-u1'))).status).toBe(403)
  })

  it('repairs a workspace whose owner type was already relabelled', async () => {
    await api.save(workspace('u1'), asUser('tok-u1'))
    db.exec("UPDATE scenes SET owner_type = 'guest'")
    expect((await api.save(workspace('u1'), asUser('tok-u1'))).ok).toBe(true)
    expect(owner()).toEqual({ created_by: 'u1', owner_type: 'user' })
  })
})
