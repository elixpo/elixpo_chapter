import assert from 'node:assert/strict'
import test from 'node:test'

import {
  getAuthenticatedUser,
  resolveAuthSession,
} from '../src/lib/serverAuth.js'
import { normalizeMcpGrantScopes, sanitizeGrant } from '../src/lib/mcpGrants.js'

function requestWith({ bearer, cookie, refreshToken } = {}) {
  return {
    headers: {
      get(name) {
        return name.toLowerCase() === 'authorization' && bearer ? `Bearer ${bearer}` : null
      },
    },
    cookies: {
      get(name) {
        if (name === 'lixsketch-session' && cookie) {
          return { value: encodeURIComponent(JSON.stringify(cookie)) }
        }
        if (name === 'lixsketch-refresh-token' && refreshToken) {
          return { value: refreshToken }
        }
        return undefined
      },
    },
  }
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body
    },
  }
}

function profileFor(token) {
  return { id: `user-${token}`, email: `${token}@example.com`, displayName: token }
}

test('server auth accepts the current bearer token and falls back to its cookie', async () => {
  const originalFetch = globalThis.fetch
  const tokens = []
  globalThis.fetch = async (_url, options) => {
    tokens.push(options.headers.Authorization)
    return jsonResponse(200, { id: 'user-1', email: 'owner@example.com', displayName: 'Owner' })
  }

  try {
    const bearerUser = await getAuthenticatedUser(requestWith({
      bearer: 'current-token',
      cookie: { sessionToken: 'stale-token', user: { email: 'stale@example.com' } },
    }))
    const cookieUser = await getAuthenticatedUser(requestWith({
      cookie: { sessionToken: 'cookie-token', user: { email: 'owner@example.com' } },
    }))

    assert.equal(bearerUser.id, 'user-1')
    assert.equal(cookieUser.id, 'user-1')
    assert.deepEqual(tokens, ['Bearer current-token', 'Bearer cookie-token'])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('expired sessions refresh with the confidential client secret', async () => {
  const originalFetch = globalThis.fetch
  const originalClientId = process.env.NEXT_PUBLIC_ELIXPO_AUTH_CLIENT_ID
  const originalSecret = process.env.ELIXPO_AUTH_CLIENT_SECRET
  const meTokens = []
  let tokenBody = null

  process.env.NEXT_PUBLIC_ELIXPO_AUTH_CLIENT_ID = 'lixsketch-client'
  process.env.ELIXPO_AUTH_CLIENT_SECRET = 'client-secret'
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/api/auth/token')) {
      tokenBody = JSON.parse(options.body)
      return jsonResponse(200, { access_token: 'refreshed-token', refresh_token: 'rotated-refresh', expires_in: 900 })
    }
    meTokens.push(options.headers.Authorization)
    if (options.headers.Authorization === 'Bearer refreshed-token') {
      return jsonResponse(200, profileFor('refreshed-token'))
    }
    return jsonResponse(401, { error: 'expired' })
  }

  try {
    const session = await resolveAuthSession(requestWith({
      cookie: { sessionToken: 'expired-token', user: { email: 'owner@example.com' } },
      refreshToken: 'refresh-1',
    }))

    assert.equal(session.user.id, 'user-refreshed-token')
    assert.equal(session.sessionToken, 'refreshed-token')
    assert.equal(session.refreshed.refresh_token, 'rotated-refresh')
    assert.deepEqual(tokenBody, {
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      client_id: 'lixsketch-client',
      client_secret: 'client-secret',
    })
    assert.deepEqual(meTokens, ['Bearer expired-token', 'Bearer refreshed-token'])
  } finally {
    globalThis.fetch = originalFetch
    if (originalClientId === undefined) delete process.env.NEXT_PUBLIC_ELIXPO_AUTH_CLIENT_ID
    else process.env.NEXT_PUBLIC_ELIXPO_AUTH_CLIENT_ID = originalClientId
    if (originalSecret === undefined) delete process.env.ELIXPO_AUTH_CLIENT_SECRET
    else process.env.ELIXPO_AUTH_CLIENT_SECRET = originalSecret
  }
})

test('a stale bearer token falls back to the newer cookie session', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (_url, options) => {
    if (options.headers.Authorization === 'Bearer cookie-token') {
      return jsonResponse(200, profileFor('cookie-token'))
    }
    return jsonResponse(401, { error: 'expired' })
  }

  try {
    const session = await resolveAuthSession(requestWith({
      bearer: 'stale-token',
      cookie: { sessionToken: 'cookie-token', user: { email: 'owner@example.com' } },
    }))

    assert.equal(session.user.id, 'user-cookie-token')
    assert.equal(session.sessionToken, 'cookie-token')
    assert.equal(session.refreshed, null)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('MCP grants expose the effective canvas scopes', () => {
  assert.deepEqual(sanitizeGrant({ id: 'read', permission: 'read' }).scopes, ['canvas:read'])
  assert.deepEqual(sanitizeGrant({ id: 'edit', permission: 'edit' }).scopes, ['canvas:read', 'canvas:write'])
  assert.equal(normalizeMcpGrantScopes(['canvas:read'], 'edit').permission, 'read')
  assert.equal(normalizeMcpGrantScopes(['canvas:read', 'canvas:write'], 'read').permission, 'edit')
  assert.throws(() => normalizeMcpGrantScopes([], 'edit'), /canvas:read is required/)
  assert.throws(() => normalizeMcpGrantScopes(['canvas:read', 'admin'], 'read'), /Unsupported MCP scope/)
})
