import { bindings, config, originFor } from '@/lib/cloudflare'
import { encode, randomToken, text } from '@/lib/encoding'

const AUTHORIZE = 'https://discord.com/oauth2/authorize'
const TOKEN = 'https://discord.com/api/oauth2/token'
const REVOKE = 'https://discord.com/api/oauth2/token/revoke'
const ME = 'https://discord.com/api/users/@me'
/** Linking only needs to know who the Discord user is, once. */
export const SCOPE = 'identify'

export interface DiscordLink {
  discordUserId: string
  discordUsername: string
  linkedAt: number
}

export function verifier(): string {
  return randomToken(48)
}

export async function challenge(value: string): Promise<string> {
  return encode(new Uint8Array(await crypto.subtle.digest('SHA-256', text(value))))
}

function redirectUri(requestUrl: string): string {
  return `${originFor(requestUrl)}/api/integrations/discord/callback`
}

function basicAuth(clientId: string, clientSecret: string): string {
  return `Basic ${btoa(`${clientId}:${clientSecret}`)}`
}

export async function authorizeUrl(state: string, pkce: string, requestUrl: string): Promise<string> {
  const clientId = (await config()).discordClientId
  if (!clientId) throw new Error('Discord client is not configured')
  const url = new URL(AUTHORIZE)
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri(requestUrl),
    scope: SCOPE,
    state,
    prompt: 'consent',
    code_challenge: pkce,
    code_challenge_method: 'S256',
  }).toString()
  return url.toString()
}

/**
 * Exchanges the code, reads the Discord user once, then revokes the token.
 * The access token is never stored: linking only needs the user's id and name.
 */
export async function discordIdentity(code: string, pkceVerifier: string, requestUrl: string): Promise<{ id: string; username: string }> {
  const env = await config()
  if (!env.discordClientId || !env.discordClientSecret) throw new Error('Discord client is not configured')
  const auth = basicAuth(env.discordClientId, env.discordClientSecret)
  const response = await fetch(TOKEN, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri(requestUrl),
      code_verifier: pkceVerifier,
    }),
  })
  const tokens = await response.json().catch(() => ({})) as { access_token?: string; scope?: string }
  if (!response.ok || !tokens.access_token) throw new Error('Discord token exchange failed')
  const accessToken = tokens.access_token
  try {
    const userResponse = await fetch(ME, { headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' } })
    const user = await userResponse.json().catch(() => ({})) as { id?: string; username?: string; discriminator?: string }
    if (!userResponse.ok || !user.id || !/^\d{5,25}$/.test(user.id) || !user.username) throw new Error('Discord profile lookup failed')
    const username = user.discriminator && user.discriminator !== '0' ? `${user.username}#${user.discriminator}` : user.username
    return { id: user.id, username: username.slice(0, 64) }
  } finally {
    await fetch(REVOKE, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: accessToken, token_type_hint: 'access_token' }),
    }).catch(() => undefined)
  }
}

export async function discordLink(userId: string): Promise<DiscordLink | null> {
  try {
    const row = await (await bindings()).DB.prepare(
      'SELECT discord_user_id, discord_username, linked_at FROM discord_links WHERE user_id = ?',
    ).bind(userId).first<{ discord_user_id: string; discord_username: string; linked_at: number }>()
    return row ? { discordUserId: row.discord_user_id, discordUsername: row.discord_username, linkedAt: row.linked_at } : null
  } catch {
    // Before migration 0005 runs, show the account as not linked.
    return null
  }
}

