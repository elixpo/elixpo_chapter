import { NextResponse } from 'next/server'
import { applySessionCookies, clearSessionCookies, resolveAuthSession } from '@/lib/serverAuth'

export const runtime = 'edge'

export async function GET(request) {
  const { user, sessionToken, refreshed } = await resolveAuthSession(request)

  if (!user || !sessionToken) {
    return clearSessionCookies(NextResponse.json({ error: 'Not authenticated' }, { status: 401 }))
  }

  const response = NextResponse.json({ sessionToken, user }, { headers: { 'Cache-Control': 'no-store' } })
  return applySessionCookies(response, { sessionToken, user, refreshed })
}

export async function DELETE() {
  return clearSessionCookies(NextResponse.json({ signedOut: true }))
}
