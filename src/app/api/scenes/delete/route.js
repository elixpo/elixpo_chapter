import { NextResponse } from 'next/server'
import { getCloudflareBindings } from '@/lib/cloudflare'
import { actorOwnsScene, forbidden, resolveWorkspaceActor, unauthorized } from '@/lib/workspaceAuth'

export const runtime = 'edge'

// Only the workspace owner can delete it. Share tokens are not accepted:
// they appear in view-only /s/<token> links, so holding one must never be
// enough to delete a workspace.
export async function DELETE(request) {
  try {
    const { DB } = getCloudflareBindings()
    const body = await request.json().catch(() => ({}))
    if (!body.sessionId || typeof body.sessionId !== 'string') {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 })
    }

    const actor = await resolveWorkspaceActor(request, body.createdBy)
    if (!actor) return unauthorized(NextResponse)

    const scene = await DB.prepare(
      `SELECT id, created_by, owner_type, guest_secret_hash FROM scenes WHERE session_id = ?`
    ).bind(body.sessionId).first()
    if (!scene) {
      return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })
    }
    if (!actorOwnsScene(actor, scene).owns) return forbidden(NextResponse)

    await DB.batch([
      DB.prepare(`DELETE FROM canvas_docs WHERE session_id = ?`).bind(body.sessionId),
      DB.prepare(`DELETE FROM image_assets WHERE session_id = ?`).bind(body.sessionId),
      DB.prepare(`DELETE FROM scene_permissions WHERE scene_id = ?`).bind(scene.id),
      DB.prepare(`DELETE FROM scenes WHERE id = ?`).bind(scene.id),
    ])

    return NextResponse.json({ success: true })
  } catch (err) {
    console.error('[api/scenes/delete] Error:', err)
    return NextResponse.json({ error: 'Failed to delete scene' }, { status: 500 })
  }
}
