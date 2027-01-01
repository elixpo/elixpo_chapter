import useAuthStore from '@/store/useAuthStore'

// Must match GUEST_SECRET_HEADER in src/lib/workspaceAuth.js.
const GUEST_SECRET_HEADER = 'X-Lixsketch-Guest-Secret'
const GUEST_SECRET_KEY = 'lixsketch-guest-secret'

/**
 * Per-browser secret proving guest workspace ownership. Unlike the guest id,
 * it is never sent to collaboration rooms or other users.
 */
export function getGuestSecret() {
  if (typeof window === 'undefined') return null
  try {
    let secret = localStorage.getItem(GUEST_SECRET_KEY)
    if (!secret || secret.length < 32) {
      const bytes = crypto.getRandomValues(new Uint8Array(32))
      secret = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
      localStorage.setItem(GUEST_SECRET_KEY, secret)
    }
    return secret
  } catch {
    return null
  }
}

/**
 * Key that gives this browser a stable guest identity in collaboration rooms.
 * Derived one-way from the guest secret, so a room never sees the secret.
 */
export async function getRoomGuestKey() {
  const secret = getGuestSecret()
  if (!secret || !globalThis.crypto?.subtle) return null
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`lixsketch-room-key:${secret}`))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Headers that authorize workspace save / delete / list requests. */
export function workspaceAuthHeaders(extra = {}) {
  const { isAuthenticated, sessionToken } = useAuthStore.getState()
  if (isAuthenticated && sessionToken) {
    return { ...extra, Authorization: `Bearer ${sessionToken}` }
  }
  const secret = getGuestSecret()
  return secret ? { ...extra, [GUEST_SECRET_HEADER]: secret } : { ...extra }
}
