import { NextResponse } from 'next/server'
import { getCloudflareBindings } from '@/lib/cloudflare'
import { checkAiQuota } from '@/lib/aiQuota'

export const runtime = 'edge'

export async function GET(request) {
  try {
    const { DB } = getCloudflareBindings()
    const url = new URL(request.url)
    const userId = url.searchParams.get('userId')
    const guestId = url.searchParams.get('guestId')

    if (!userId && !guestId) {
      return NextResponse.json({ error: 'Missing userId or guestId' }, { status: 400 })
    }

    if (!DB) {
      console.warn('[api/ai/quota] D1 binding missing. Returning default local quota.')
      return NextResponse.json({
        used: 0,
        limit: 10,
        remaining: 10,
        tier: 'free',
      })
    }

    const quota = await checkAiQuota(DB, { userId, guestId })

    return NextResponse.json({
      used: quota.used,
      limit: quota.limit,
      remaining: quota.remaining,
      tier: quota.tier,
    })
  } catch (err) {
    console.error('[api/ai/quota] Error:', err)
    return NextResponse.json({ error: 'Failed to fetch AI quota' }, { status: 500 })
  }
}
