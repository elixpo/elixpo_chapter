import { NextResponse } from 'next/server'
import { getCloudflareBindings } from '@/lib/cloudflare'
import { checkAiQuota, formatPostUsageQuota, recordAiUsage } from '@/lib/aiQuota'

export const runtime = 'edge'

export async function POST(request) {
  try {
    const { DB } = getCloudflareBindings()
    let body
    try {
      body = await request.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    if (!body?.userId && !body?.guestId) {
      return NextResponse.json({ error: 'Missing userId or guestId' }, { status: 400 })
    }

    if (!DB) {
      console.warn('[api/ai/usage] D1 binding missing. Skipping DB insert and assuming local dev quota.')
      return NextResponse.json({
        used: 1,
        limit: 10,
        remaining: 9,
      })
    }

    const quota = await checkAiQuota(DB, {
      userId: body.userId || null,
      guestId: body.guestId || null,
    })

    if (!quota.allowed) {
      return NextResponse.json(
        { error: 'Daily AI limit reached', quotaExceeded: true, used: quota.used, limit: quota.rawLimit },
        { status: 429 }
      )
    }

    await recordAiUsage(DB, {
      userId: body.userId || null,
      guestId: body.guestId || null,
      mode: body.mode || 'lixscript',
    })

    const updated = formatPostUsageQuota(quota)
    return NextResponse.json({
      used: updated.used,
      limit: updated.limit,
      remaining: updated.remaining,
    })
  } catch (err) {
    console.error('[api/ai/usage] Error:', err)
    return NextResponse.json({ error: 'Failed to record AI usage' }, { status: 500 })
  }
}
