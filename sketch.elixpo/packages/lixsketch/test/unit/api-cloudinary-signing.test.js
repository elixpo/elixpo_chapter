import { createHash, createHmac } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ DB: null }))
vi.mock('@/lib/cloudflare', () => ({
  getCloudflareBindings: () => ({ DB: h.DB }),
}))
vi.mock('next/server', () => ({
  NextResponse: { json: (body, init) => new Response(JSON.stringify(body), init) },
}))

import { POST as nextSign } from '../../../../src/app/api/images/sign/route.js'
import worker from '../../../../worker/src/index.ts'

// getBuiltinModule because Vite does not know the prefix-only node:sqlite.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
const migrations = new URL('../../../../worker/migrations/', import.meta.url)

const API_KEY = 'test-cloudinary-key'
const API_SECRET = 'test-cloudinary-secret'
const USER_TOKEN = 'tok-u1'
const SESSION_ID = 'ws_sign_test-1'

const sha256Hex = (input) => createHash('sha256').update(input).digest('hex')
const hmacSha256Hex = (secret, input) => createHmac('sha256', secret).update(input).digest('hex')

let db
let originalKey
let originalSecret

const statement = (sql, args = []) => ({
  bind: (...values) => statement(sql, values),
  first: async () => db.prepare(sql).get(...args) ?? null,
  all: async () => ({ results: db.prepare(sql).all(...args) }),
  run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
})

const env = () => ({
  DB: h.DB,
  KV: { get: async () => null },
  ELIXPO_AUTH_URL: 'https://accounts.test',
  CLOUDINARY_KEY: API_KEY,
  CLOUDINARY_SECRET: API_SECRET,
})

const req = (path, { method = 'POST', body, headers = {} } = {}) => new Request(`https://x.test${path}`, {
  method,
  headers: { 'Content-Type': 'application/json', ...headers },
  body: body !== undefined ? JSON.stringify(body) : undefined,
})

const countAssets = (sessionId = SESSION_ID) =>
  db.prepare('SELECT COUNT(*) AS count FROM image_assets WHERE session_id = ?').get(sessionId).count

const assetById = (publicId) =>
  db.prepare('SELECT public_id, session_id FROM image_assets WHERE public_id = ?').get(publicId)

beforeEach(() => {
  originalKey = process.env.CLOUDINARY_KEY_
  originalSecret = process.env.CLOUDINARY_KEY_SECRET
  process.env.CLOUDINARY_KEY_ = API_KEY
  process.env.CLOUDINARY_KEY_SECRET = API_SECRET

  db = new DatabaseSync(':memory:')
  for (const file of readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(file, migrations), 'utf8'))
  }
  h.DB = {
    prepare: (sql) => statement(sql),
    batch: async (statements) => { for (const item of statements) await item.run() },
  }
  db.exec("INSERT INTO users (id, email, display_name, tier) VALUES ('u1', 'a@example.com', 'A', 'free')")
  db.exec(
    `INSERT INTO scenes (id, session_id, encrypted_data, workspace_name, created_by, owner_type)
     VALUES ('sc-1', '${SESSION_ID}', 'x', 'Test', 'u1', 'user')`
  )
})

afterEach(() => {
  if (originalKey === undefined) delete process.env.CLOUDINARY_KEY_
  else process.env.CLOUDINARY_KEY_ = originalKey
  if (originalSecret === undefined) delete process.env.CLOUDINARY_KEY_SECRET
  else process.env.CLOUDINARY_KEY_SECRET = originalSecret
  vi.unstubAllGlobals()
})

describe('Cloudinary upload signing (#466)', () => {
  it('Next.js POST /api/images/sign returns a plain hex SHA-256 signature', async () => {
    const res = await nextSign(req('/api/images/sign', {
      body: { sessionId: SESSION_ID, filename: 'photo.png', sizeBytes: 1024 },
    }))
    expect(res.status).toBe(200)
    const data = await res.json()
    const paramsToSign = `folder=${data.folder}&public_id=${data.publicId}&timestamp=${data.timestamp}`
    expect(data.signature).toMatch(/^[0-9a-f]{64}$/)
    expect(data.signature).toBe(sha256Hex(paramsToSign + API_SECRET))
    expect(data.signature).not.toBe(hmacSha256Hex(API_SECRET, paramsToSign + API_SECRET))
  })

  it('Worker POST /api/images/sign returns a plain hex SHA-256 signature and records the asset', async () => {
    const res = await worker.fetch(req('/api/images/sign', {
      body: { sessionId: SESSION_ID, filename: 'photo.png', sizeBytes: 2048 },
    }), env())
    expect(res.status).toBe(200)
    const data = await res.json()
    const paramsToSign = `folder=${data.folder}&public_id=${data.publicId}&timestamp=${data.timestamp}`
    expect(data.signature).toMatch(/^[0-9a-f]{64}$/)
    expect(data.signature).toBe(sha256Hex(paramsToSign + API_SECRET))
    expect(data.signature).not.toBe(hmacSha256Hex(API_SECRET, paramsToSign + API_SECRET))
    expect(assetById(data.publicId)).toEqual({ public_id: data.publicId, session_id: SESSION_ID })
  })
})

describe('Worker Cloudinary deletion (#466)', () => {
  const publicId = `lixsketch/${SESSION_ID}/img_1`

  const seedAsset = (id = publicId) => {
    db.prepare(
      `INSERT INTO image_assets (public_id, session_id, size_bytes, status, storage_provider)
       VALUES (?, ?, 1024, 'complete', 'platform_cloudinary')`
    ).run(id, SESSION_ID)
  }

  const stubFetchWithAuth = (cloudinaryHandler) => {
    vi.stubGlobal('fetch', async (url, init = {}) => {
      const target = String(url)
      if (target.endsWith('/api/auth/me')) {
        const auth = new Headers(init.headers).get('Authorization') || ''
        if (auth === `Bearer ${USER_TOKEN}`) return new Response(JSON.stringify({ id: 'u1' }), { status: 200 })
        return new Response('{}', { status: 401 })
      }
      return cloudinaryHandler(target, init)
    })
  }

  const deleteRequest = (body) => worker.fetch(
    req('/api/images/delete', {
      method: 'DELETE',
      body,
      headers: { Authorization: `Bearer ${USER_TOKEN}` },
    }),
    env()
  )

  it('signs /image/destroy with plain SHA-256 and deletes DB row when result is ok', async () => {
    seedAsset()
    let capturedBody = null
    stubFetchWithAuth(async (url, init) => {
      expect(url).toBe('https://api.cloudinary.com/v1_1/elixpo/image/destroy')
      capturedBody = JSON.parse(init.body)
      return new Response(JSON.stringify({ result: 'ok' }), { status: 200 })
    })

    const res = await deleteRequest({ publicId })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, result: 'ok' })

    const paramsToSign = `public_id=${publicId}&timestamp=${capturedBody.timestamp}`
    expect(capturedBody.signature).toBe(sha256Hex(paramsToSign + API_SECRET))
    expect(capturedBody.signature).not.toBe(hmacSha256Hex(API_SECRET, paramsToSign + API_SECRET))
    expect(assetById(publicId)).toBeUndefined()
  })

  it('deletes stale DB row when Cloudinary responds with not found', async () => {
    seedAsset()
    stubFetchWithAuth(async () => new Response(JSON.stringify({ result: 'not found' }), { status: 200 }))

    const res = await deleteRequest({ publicId })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, result: 'not found' })
    expect(assetById(publicId)).toBeUndefined()
  })

  it('keeps DB row and returns 502 when Cloudinary responds 401', async () => {
    seedAsset()
    stubFetchWithAuth(async () => new Response(JSON.stringify({ error: { message: 'Invalid Signature' } }), { status: 401 }))

    const res = await deleteRequest({ publicId })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({
      error: 'Failed to delete image from Cloudinary',
      details: 'Invalid Signature',
    })
    expect(assetById(publicId)).toEqual({ public_id: publicId, session_id: SESSION_ID })
  })

  it('keeps DB row and returns 502 when Cloudinary responds 500 with non-JSON text', async () => {
    seedAsset()
    stubFetchWithAuth(async () => new Response('Internal Server Error', { status: 500 }))

    const res = await deleteRequest({ publicId })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({
      error: 'Failed to delete image from Cloudinary',
      details: 'HTTP 500',
    })
    expect(assetById(publicId)).toEqual({ public_id: publicId, session_id: SESSION_ID })
  })

  it('keeps DB row and returns 502 when Cloudinary responds 200 with result error', async () => {
    seedAsset()
    stubFetchWithAuth(async () => new Response(JSON.stringify({ result: 'error' }), { status: 200 }))

    const res = await deleteRequest({ publicId })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({
      error: 'Failed to delete image from Cloudinary',
      details: 'error',
    })
    expect(assetById(publicId)).toEqual({ public_id: publicId, session_id: SESSION_ID })
  })

  it('keeps DB rows and returns 502 when session folder delete fails', async () => {
    seedAsset(`lixsketch/${SESSION_ID}/img_1`)
    seedAsset(`lixsketch/${SESSION_ID}/img_2`)
    stubFetchWithAuth(async (url) => {
      if (url.includes('/resources/image/upload')) {
        return new Response('Unauthorized', { status: 401 })
      }
      return new Response('{}', { status: 200 })
    })

    const res = await deleteRequest({ sessionId: SESSION_ID })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({
      error: 'Failed to delete images from Cloudinary',
      details: 'Cloudinary folder delete failed (401)',
    })
    expect(countAssets()).toBe(2)
  })

  it('deletes session DB rows when resources delete succeeds even if folder delete returns 404', async () => {
    seedAsset(`lixsketch/${SESSION_ID}/img_1`)
    seedAsset(`lixsketch/${SESSION_ID}/img_2`)
    stubFetchWithAuth(async (url) => {
      if (url.includes('/resources/image/upload')) {
        return new Response(JSON.stringify({ deleted: {} }), { status: 200 })
      }
      if (url.includes('/folders/')) {
        return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const res = await deleteRequest({ sessionId: SESSION_ID })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(countAssets()).toBe(0)
  })
})
