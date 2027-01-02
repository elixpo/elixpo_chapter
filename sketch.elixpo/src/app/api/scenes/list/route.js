import { NextResponse } from 'next/server'
import { getCloudflareBindings } from '@/lib/cloudflare'
import { getPlanLimits, normalizePlanTier } from '@/lib/planLimits'
import { resolveWorkspaceActor, unauthorized } from '@/lib/workspaceAuth'

export const runtime = 'edge'

export async function GET(request) {
  try {
    const { DB } = getCloudflareBindings()
    const url = new URL(request.url)
    // List only the caller's own workspaces: the verified user, or the guest
    // whose secret matches. The query parameters can no longer pick a victim.
    const actor = await resolveWorkspaceActor(request, url.searchParams.get('guestId'))
    if (!actor) return unauthorized(NextResponse)
    const userId = actor.type === 'user' ? actor.id : null
    const identifier = actor.id
    const ownerType = actor.type
    // Guest workspaces saved before guest secrets existed (no hash) are
    // claimed on the owner's next save and listed from then on; listing them
    // earlier would expose their share tokens to anyone who knows the id.
    const guestFilter = actor.type === 'guest' ? ' AND s.guest_secret_hash = ?' : ''

    const scenes = await DB.prepare(
      `SELECT s.id, s.session_id, s.workspace_name, s.created_at, s.updated_at,
              s.last_accessed_at, s.size_bytes, s.view_count,
              (SELECT COUNT(*) FROM mcp_workspace_grants mg
               WHERE mg.scene_id = s.id AND mg.revoked_at IS NULL
                 AND mg.expires_at > datetime('now')) AS active_mcp_grants,
              sp.token, wi.mode AS template_mode,
              CASE WHEN wi.mode = 'fork' AND wt.status = 'published' THEN wt.slug ELSE NULL END AS template_slug,
              CASE WHEN wi.mode = 'fork' THEN wt.title ELSE NULL END AS template_title
       FROM scenes s
       LEFT JOIN scene_permissions sp ON sp.scene_id = s.id
       LEFT JOIN workspace_template_instances wi ON wi.scene_id = s.id
       LEFT JOIN workspace_templates wt ON wt.id = wi.template_id
       WHERE s.created_by = ? AND s.owner_type = ?${guestFilter}
       ORDER BY s.last_accessed_at DESC`
    ).bind(identifier, ownerType, ...(actor.type === 'guest' ? [actor.secretHash] : [])).all()

    let tier = 'guest'
    if (userId) {
      const user = await DB.prepare(`SELECT tier FROM users WHERE id = ?`).bind(userId).first()
      tier = normalizePlanTier(user?.tier, true)
    }
    const maxWorkspaces = getPlanLimits(tier).workspaces

    return NextResponse.json({
      workspaces: scenes.results || [],
      maxWorkspaces,
      count: scenes.results?.length || 0,
    })
  } catch (err) {
    console.error('[api/scenes/list] Error:', err)
    return NextResponse.json({ error: 'Failed to list workspaces' }, { status: 500 })
  }
}
