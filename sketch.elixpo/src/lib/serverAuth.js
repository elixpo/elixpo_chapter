export const ELIXPO_AUTH_URL = process.env.ELIXPO_AUTH_URL || 'https://accounts.elixpo.com'

const SESSION_MAX_AGE = 7 * 24 * 60 * 60
const REFRESH_MAX_AGE = 30 * 24 * 60 * 60

export function readAuthCookie(request) {
  try {
    const raw = request.cookies.get('lixsketch-session')?.value
    if (!raw) return null
    try {
      return JSON.parse(raw)
    } catch {
      return JSON.parse(decodeURIComponent(raw))
    }
  } catch {
    return null
  }
}

export function readAuthBearerToken(request) {
  try {
    const authorization = request.headers.get('authorization') || ''
    const match = authorization.match(/^Bearer\s+(.+)$/i)
    return match?.[1]?.trim() || null
  } catch {
    return null
  }
}

export async function getUserForAccessToken(sessionToken, savedUser = null) {
  if (!sessionToken) return null
  try {
    const response = await fetch(`${ELIXPO_AUTH_URL}/api/auth/me`, {
      headers: { Authorization: `Bearer ${sessionToken}` },
      cache: 'no-store',
    })
    if (!response.ok) return null
    const profile = await response.json()
    const id = profile.id || profile.userId
    if (!id) return null
    return {
      id,
      email: profile.email || savedUser?.email || null,
      displayName: profile.displayName || savedUser?.displayName || null,
      avatar: profile.avatar || savedUser?.avatar || null,
      isAdmin: profile.isAdmin || false,
      tier: profile.tier || savedUser?.tier || 'free',
    }
  } catch {
    return null
  }
}

export function authCookieOptions(maxAge) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge,
  }
}

export function applySessionCookies(response, { sessionToken, user, refreshed }) {
  response.cookies.set('lixsketch-session', JSON.stringify({ sessionToken, user }), authCookieOptions(SESSION_MAX_AGE))
  if (refreshed?.refresh_token) {
    response.cookies.set('lixsketch-refresh-token', refreshed.refresh_token, authCookieOptions(REFRESH_MAX_AGE))
  }
  return response
}

export function clearSessionCookies(response) {
  response.cookies.delete('lixsketch-session')
  response.cookies.delete('lixsketch-refresh-token')
  return response
}

export async function refreshAccessToken(refreshToken) {
  const clientId = process.env.NEXT_PUBLIC_ELIXPO_AUTH_CLIENT_ID
  if (!refreshToken || !clientId) return null
  try {
    const response = await fetch(`${ELIXPO_AUTH_URL}/api/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
        // The LixSketch OAuth client is confidential, so token refresh must
        // authenticate it the same way the authorization-code exchange does.
        client_secret: process.env.ELIXPO_AUTH_CLIENT_SECRET,
      }),
      cache: 'no-store',
    })
    if (!response.ok) return null
    const tokens = await response.json()
    return tokens?.access_token ? tokens : null
  } catch {
    return null
  }
}

export async function resolveAuthSession(request) {
  const saved = readAuthCookie(request)
  const bearerToken = readAuthBearerToken(request)
  let sessionToken = bearerToken || saved?.sessionToken || null
  let user = await getUserForAccessToken(sessionToken, saved?.user)
  let refreshed = null

  // A client can hold a stale access token while the HttpOnly cookie already
  // mirrors a newer one. Try the cookie before rotating the refresh token.
  if (!user && saved?.sessionToken && saved.sessionToken !== sessionToken) {
    sessionToken = saved.sessionToken
    user = await getUserForAccessToken(sessionToken, saved?.user)
  }

  if (!user) {
    refreshed = await refreshAccessToken(request.cookies.get('lixsketch-refresh-token')?.value)
    sessionToken = refreshed?.access_token || null
    user = await getUserForAccessToken(sessionToken, saved?.user)
  }

  return { user, sessionToken, refreshed }
}

export async function getAuthenticatedUser(request) {
  const saved = readAuthCookie(request)
  // Client-side routes keep the current access token in the auth store. Use
  // an explicitly supplied bearer token first so an absent or stale mirror
  // cookie cannot make an authenticated request appear signed out.
  const sessionToken = readAuthBearerToken(request) || saved?.sessionToken
  return getUserForAccessToken(sessionToken, saved?.user)
}
