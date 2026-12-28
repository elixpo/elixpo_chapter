import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'
import { currentUser } from '@/lib/auth'
import { bindings } from '@/lib/cloudflare'
import { discordIdentity } from '@/lib/discord'
import { digest } from '@/lib/encoding'

interface Context { userId: string; session: string; verifier: string }

function finish(requestUrl: string, result: string) {
  return NextResponse.redirect(new URL(`/connect/discord?discord=${result}`, requestUrl))
}

export async function GET(request: Request) {
  const url = new URL(request.url)
  const state = url.searchParams.get('state') || ''
  const key = `discord:${state}`
  const env = await bindings()
  const stored = state ? await env.KV.get(key) : null
  if (!stored) return finish(request.url, 'invalid_state')
  await env.KV.delete(key)
  const context = JSON.parse(stored) as Context
  const code = url.searchParams.get('code')
  if (!code || url.searchParams.has('error')) return finish(request.url, 'denied')
  const user = await currentUser()
  const session = (await cookies()).get('crumb_session')?.value || ''
  if (!user || user.id !== context.userId || await digest(session) !== context.session) {
    return finish(request.url, 'invalid_session')
  }
  try {
    const discord = await discordIdentity(code, context.verifier, request.url)
    const owner = await env.DB.prepare('SELECT user_id FROM discord_links WHERE discord_user_id = ?')
      .bind(discord.id).first<{ user_id: string }>()
    // Never move a Discord account between Crumb accounts silently.
    if (owner && owner.user_id !== user.id) return finish(request.url, 'taken')
    await env.DB.prepare(`
      INSERT INTO discord_links (user_id, discord_user_id, discord_username, linked_at)
      VALUES (?, ?, ?, unixepoch())
      ON CONFLICT(user_id) DO UPDATE SET
        discord_user_id = excluded.discord_user_id,
        discord_username = excluded.discord_username,
        linked_at = excluded.linked_at
    `).bind(user.id, discord.id, discord.username).run()
    return finish(request.url, 'linked')
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error'
    // A link made by another account between the check and the write.
    if (/UNIQUE constraint failed: discord_links\.discord_user_id/.test(message)) return finish(request.url, 'taken')
    const reference = crypto.randomUUID().slice(0, 8)
    console.error(`[crumb/discord] callback failed ref=${reference}`, message)
    return NextResponse.redirect(new URL(`/connect/discord?discord=failed&error_ref=${reference}`, request.url))
  }
}
