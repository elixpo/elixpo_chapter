import assert from 'node:assert/strict'
import test from 'node:test'

import {
  GUEST_SECRET_HEADER,
  actorOwnsScene,
  hashGuestSecret,
  isGuestId,
  resolveWorkspaceActor,
} from '../src/lib/workspaceAuth.js'

const SECRET = 'a'.repeat(64)

function request({ guestSecret, bearer } = {}) {
  return {
    headers: {
      get(name) {
        const key = name.toLowerCase()
        if (key === GUEST_SECRET_HEADER && guestSecret) return guestSecret
        if (key === 'authorization' && bearer) return `Bearer ${bearer}`
        return null
      },
    },
    cookies: { get: () => undefined },
  }
}

test('guest ids must look like generated guest ids', () => {
  assert.equal(isGuestId('guest-lz3k9-ab12'), true)
  for (const id of ['user-1', 'guest-', 'guest-a b', '', null, 42, 'GUEST-x']) {
    assert.equal(isGuestId(id), false, String(id))
  }
})

test('a guest actor needs both a guest id and a long enough secret', async () => {
  const actor = await resolveWorkspaceActor(request({ guestSecret: SECRET }), 'guest-abc')
  assert.deepEqual(actor, { type: 'guest', id: 'guest-abc', secretHash: await hashGuestSecret(SECRET) })
  assert.equal(await resolveWorkspaceActor(request(), 'guest-abc'), null)
  assert.equal(await resolveWorkspaceActor(request({ guestSecret: 'short' }), 'guest-abc'), null)
  assert.equal(await resolveWorkspaceActor(request({ guestSecret: SECRET }), 'not-a-guest'), null)
})

test('a client cannot become a signed-in user by claiming their id', async () => {
  // No valid session: a user id in createdBy resolves to nobody.
  assert.equal(await resolveWorkspaceActor(request({ guestSecret: SECRET }), 'user-victim'), null)
})

test('user workspaces belong only to the verified user', () => {
  const scene = { created_by: 'user-1', owner_type: 'user', guest_secret_hash: null }
  assert.deepEqual(actorOwnsScene({ type: 'user', id: 'user-1' }, scene), { owns: true, claim: false })
  assert.equal(actorOwnsScene({ type: 'user', id: 'user-2' }, scene).owns, false)
  assert.equal(actorOwnsScene({ type: 'guest', id: 'user-1', secretHash: 'x' }, scene).owns, false)
})

test('guest workspaces need the matching secret hash, not just the shared guest id', async () => {
  const hash = await hashGuestSecret(SECRET)
  const scene = { created_by: 'guest-abc', owner_type: 'guest', guest_secret_hash: hash }
  assert.equal(actorOwnsScene({ type: 'guest', id: 'guest-abc', secretHash: hash }, scene).owns, true)
  const attacker = { type: 'guest', id: 'guest-abc', secretHash: await hashGuestSecret('b'.repeat(64)) }
  assert.equal(actorOwnsScene(attacker, scene).owns, false)
  assert.equal(actorOwnsScene({ type: 'user', id: 'user-1' }, scene).owns, false)
})

test('a legacy guest workspace without a hash is claimable once by its guest id', () => {
  const scene = { created_by: 'guest-abc', owner_type: 'guest', guest_secret_hash: null }
  assert.deepEqual(actorOwnsScene({ type: 'guest', id: 'guest-abc', secretHash: 'h' }, scene), { owns: true, claim: true })
  assert.equal(actorOwnsScene({ type: 'guest', id: 'guest-other', secretHash: 'h' }, scene).owns, false)
})

test('unowned share snapshots cannot be overwritten by anyone', () => {
  const snapshot = { created_by: null, owner_type: 'guest', guest_secret_hash: null }
  assert.equal(actorOwnsScene({ type: 'guest', id: 'guest-abc', secretHash: 'h' }, snapshot).owns, false)
  assert.equal(actorOwnsScene({ type: 'user', id: 'user-1' }, snapshot).owns, false)
})

// --- AI quota identity (finding 4) ---
import { guestQuotaKey, resolveAiQuotaIdentity } from '../src/lib/aiQuotaIdentity.js'

function aiRequest(ip) {
  return {
    headers: { get: (name) => (name.toLowerCase() === 'cf-connecting-ip' ? ip : null) },
    cookies: { get: () => undefined },
  }
}

test('AI requests without a session are metered by client IP, not by a claimed id', async () => {
  const identity = await resolveAiQuotaIdentity(aiRequest('203.0.113.7'))
  assert.equal(identity.userId, null)
  assert.match(identity.guestId, /^ip-[0-9a-f]{32}$/)
  // Same IP, same bucket; a different IP, a different one.
  assert.equal(identity.guestId, await guestQuotaKey(aiRequest('203.0.113.7')))
  assert.notEqual(identity.guestId, await guestQuotaKey(aiRequest('198.51.100.2')))
  // The raw IP is not stored.
  assert.equal(identity.guestId.includes('203.0.113.7'), false)
})
