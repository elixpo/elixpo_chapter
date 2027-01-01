import { getAuthenticatedUser } from './serverAuth.js'

/** Stable, non-reversible guest quota key derived from the client IP. */
export async function guestQuotaKey(request) {
  const ip = request.headers.get('cf-connecting-ip')
    || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || 'unknown'
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`lixsketch-ai:${ip}`))
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
  return `ip-${hex.slice(0, 32)}`
}

/**
 * Who an AI request is metered against. Signed-in users come only from the
 * verified session; everyone else is a guest keyed by client IP, so a
 * client-chosen userId/guestId (or none) can neither skip, reset nor spend
 * someone else's daily limit.
 */
export async function resolveAiQuotaIdentity(request) {
  const user = await getAuthenticatedUser(request)
  if (user?.id) return { userId: String(user.id), guestId: null }
  return { userId: null, guestId: await guestQuotaKey(request) }
}
