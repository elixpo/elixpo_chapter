import { NextResponse } from 'next/server'
import { getCloudflareBindings } from '@/lib/cloudflare'
import { getPlanLimits, normalizePlanTier } from '@/lib/planLimits'
import { validateImageSignPayload } from '@/lib/sceneValidation'

export const runtime = 'edge'

export async function POST(request) {
  try {
    let body
    try {
      body = await request.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    const validation = validateImageSignPayload(body, process.env)
    if (!validation.ok) {
      return NextResponse.json({ error: validation.error }, { status: validation.status })
    }
    const {
      sessionId,
      requestedBytes,
      timestamp,
      folder,
      publicId,
      apiSecret,
      apiKey,
    } = validation

    const { DB } = getCloudflareBindings()
    const scene = await DB.prepare(`SELECT created_by, owner_type FROM scenes WHERE session_id = ?`)
      .bind(sessionId).first()
    let tier = 'guest'
    if (scene?.owner_type === 'user' && scene.created_by) {
      const user = await DB.prepare(`SELECT tier FROM users WHERE id = ?`).bind(scene.created_by).first()
      tier = normalizePlanTier(user?.tier, true)
    }
    const limitBytes = getPlanLimits(tier).imageBytesPerWorkspace
    const usage = await DB.prepare(
      `SELECT COALESCE(SUM(size_bytes), 0) AS total FROM image_assets
       WHERE session_id = ? AND storage_provider = 'platform_cloudinary'
         AND (status = 'complete' OR created_at >= datetime('now', '-1 hour'))`
    ).bind(sessionId).first()
    if ((usage?.total || 0) + requestedBytes > limitBytes) {
      return NextResponse.json({
        error: 'IMAGE_LIMIT',
        message: `This workspace allows ${Math.round(limitBytes / (1024 * 1024))} MB of images.`,
        usedBytes: usage?.total || 0,
        limitBytes,
      }, { status: 429 })
    }

    await DB.prepare(
      `INSERT INTO image_assets (public_id, session_id, size_bytes, status, storage_provider)
       VALUES (?, ?, ?, 'pending', 'platform_cloudinary')
       ON CONFLICT(public_id) DO UPDATE SET size_bytes = excluded.size_bytes, updated_at = datetime('now')`
    ).bind(publicId, sessionId, requestedBytes).run()

    // Generate Cloudinary signature (plain hex SHA-256 digest of sorted params + apiSecret)
    const paramsToSign = `folder=${folder}&public_id=${publicId}&timestamp=${timestamp}`
    const encoder = new TextEncoder()
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(paramsToSign + apiSecret))
    const signature = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')

    return NextResponse.json({
      signature,
      timestamp,
      apiKey,
      folder,
      publicId,
      cloudName: 'elixpo',
    })
  } catch (err) {
    console.error('[api/images/sign] Error:', err)
    return NextResponse.json({ error: 'Failed to generate upload signature' }, { status: 500 })
  }
}
