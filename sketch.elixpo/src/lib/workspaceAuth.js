import { getAuthenticatedUser } from './serverAuth.js'

// Guests are identified by a client-generated `guest-…` id, which is also
// shared with everyone in a collaboration room, so the id alone proves
// nothing. Each browser therefore keeps a separate random guest secret and
// sends it in this header; scenes store only its SHA-256 hash.
export const GUEST_SECRET_HEADER = 'x-lixsketch-guest-secret'
const MIN_GUEST_SECRET_LENGTH = 32
const MAX_GUEST_SECRET_LENGTH = 256

export function isGuestId(id) {
  return typeof id === 'string' && /^guest-[A-Za-z0-9_-]{1,80}$/.test(id)
}

export async function hashGuestSecret(secret) {
  const bytes = new TextEncoder().encode(secret)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

function readGuestSecret(request) {
  const secret = request.headers.get(GUEST_SECRET_HEADER) || ''
  if (secret.length < MIN_GUEST_SECRET_LENGTH || secret.length > MAX_GUEST_SECRET_LENGTH) return null
  return secret
}

/**
 * Resolve who is acting on a workspace.
 * - Signed-in: the verified session user; `claimedGuestId` is ignored.
 * - Guest: the claimed `guest-…` id plus the hash of its secret header.
 * Returns null when neither is valid.
 */
export async function resolveWorkspaceActor(request, claimedGuestId) {
  const user = await getAuthenticatedUser(request)
  if (user?.id) return { type: 'user', id: String(user.id), secretHash: null }
  if (!isGuestId(claimedGuestId)) return null
  const secret = readGuestSecret(request)
  if (!secret) return null
  return { type: 'guest', id: claimedGuestId, secretHash: await hashGuestSecret(secret) }
}

/**
 * True when `actor` owns `scene` ({ created_by, owner_type, guest_secret_hash }).
 * Guest scenes saved before guest secrets existed (null hash) can be claimed
 * once by the guest id that created them; `claim` reports when that happens
 * so the caller can store the hash.
 */
export function actorOwnsScene(actor, scene) {
  if (!actor || !scene) return { owns: false, claim: false }
  const guestOwned = !scene.created_by || String(scene.created_by).startsWith('guest-')
  if (!guestOwned) return { owns: actor.type === 'user' && actor.id === scene.created_by, claim: false }
  if (actor.type !== 'guest' || actor.id !== scene.created_by) return { owns: false, claim: false }
  if (!scene.guest_secret_hash) return { owns: true, claim: true }
  return { owns: scene.guest_secret_hash === actor.secretHash, claim: false }
}

export function unauthorized(NextResponse, message = 'Sign in or provide a valid guest session') {
  return NextResponse.json({ error: 'UNAUTHORIZED', message }, { status: 401 })
}

export function forbidden(NextResponse) {
  return NextResponse.json({ error: 'FORBIDDEN', message: 'You do not own this workspace' }, { status: 403 })
}
