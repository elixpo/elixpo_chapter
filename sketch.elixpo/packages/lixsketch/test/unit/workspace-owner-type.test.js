import { readFileSync, readdirSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ DB: null }))
vi.mock('@/lib/cloudflare', () => ({
  getCloudflareBindings: () => ({ DB: h.DB }),
  generateToken: () => Math.random().toString(36).slice(2),
}))
vi.mock('next/server', () => ({
  NextResponse: { json: (body, init) => new Response(JSON.stringify(body), init) },
}))

import worker from '../../../../worker/src/index.ts'
import { POST } from '../../../../src/app/api/scenes/save/route.js'

// getBuiltinModule because Vite does not know the prefix-only node:sqlite.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
const migrations = new URL('../../../../worker/migrations/', import.meta.url)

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
  db.exec("INSERT INTO users (id, email, display_name, tier) VALUES ('u1', 'a@example.com', 'A', 'free')")
})

const request = (path, body) => new Request(`https://x.test${path}`, body && { method: 'POST', body: JSON.stringify(body) })
const viaWorker = (body) => worker.fetch(request('/api/scenes/save', body), { DB: h.DB })
const viaNext = (body) => POST(request('/api/scenes/save', body))
const listed = async (query) => (await (await worker.fetch(request(`/api/scenes/list?${query}`), { DB: h.DB })).json()).count
const workspace = (createdBy) => ({ sessionId: 'lx-1', encryptedData: 'x', workspaceName: 'Mine', createdBy })

describe.each([['worker', viaWorker], ['Next.js route', viaNext]])('saving an existing workspace through the %s (#450)', (_name, save) => {
  it('keeps it in the owner list after a guest save', async () => {
    expect((await save(workspace('u1'))).ok).toBe(true)
    expect((await save(workspace('guest-1'))).ok).toBe(true)
    expect(await listed('userId=u1')).toBe(1)
  })

  it('keeps a guest workspace in the guest list after a signed-in save', async () => {
    await save(workspace('guest-1'))
    await save(workspace('u1'))
    expect(await listed('guestId=guest-1')).toBe(1)
  })

  it('repairs a workspace that was already relabelled', async () => {
    await save(workspace('u1'))
    db.exec("UPDATE scenes SET owner_type = 'guest'")
    await save(workspace('u1'))
    expect(await listed('userId=u1')).toBe(1)
  })
})
