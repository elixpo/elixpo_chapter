import { NextResponse } from 'next/server'
import { getCloudflareBindings } from '@/lib/cloudflare'
import { checkAiQuota, formatPostUsageQuota, recordAiUsage } from '@/lib/aiQuota'
import { resolveAiQuotaIdentity } from '@/lib/aiQuotaIdentity'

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

    // Metered identity comes from the session or client IP, never the body.
    const { userId, guestId } = await resolveAiQuotaIdentity(request)

    if (!DB) {
      console.warn('[api/ai/usage] D1 binding missing. Skipping DB insert and assuming local dev quota.')
      return NextResponse.json({
        used: 1,
        limit: 10,
        remaining: 9,
      })
    }

    const quota = await checkAiQuota(DB, {
      userId,
      guestId,
    })

    if (!quota.allowed) {
      return NextResponse.json(
        { error: 'Daily AI limit reached', quotaExceeded: true, used: quota.used, limit: quota.rawLimit },
        { status: 429 }
      )
    }

    await recordAiUsage(DB, {
      userId,
      guestId,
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
