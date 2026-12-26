import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'
import { currentUser } from '@/lib/auth'
import { bindings } from '@/lib/cloudflare'
import { authorizeUrl, challenge, verifier } from '@/lib/discord'
import { digest, randomToken } from '@/lib/encoding'

export async function GET(request: Request) {
  const user = await currentUser()
  if (!user) {
    return NextResponse.redirect(new URL('/api/auth/login?return_to=%2Fconnect%2Fdiscord', request.url))
  }
  const session = (await cookies()).get('crumb_session')?.value || ''
  const oauthState = randomToken()
  const pkceVerifier = verifier()
  try {
    const url = await authorizeUrl(oauthState, await challenge(pkceVerifier), request.url)
    // The state is tied to this browser session and account, and used once.
    await (await bindings()).KV.put(`discord:${oauthState}`, JSON.stringify({
      userId: user.id,
      session: await digest(session),
      verifier: pkceVerifier,
    }), { expirationTtl: 600 })
    return NextResponse.redirect(url)
  } catch (error) {
    console.error('[crumb/discord] connect failed', error instanceof Error ? error.message : 'unknown error')
    return NextResponse.redirect(new URL('/connect/discord?discord=unavailable', request.url))
  }
}
