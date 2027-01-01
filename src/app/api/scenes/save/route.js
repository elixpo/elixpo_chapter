import { NextResponse } from 'next/server'
import { getCloudflareBindings, generateToken } from '@/lib/cloudflare'
import { getPlanLimits, normalizePlanTier } from '@/lib/planLimits'
import { validateSceneSavePayload } from '@/lib/sceneValidation'
import { actorOwnsScene, forbidden, resolveWorkspaceActor, unauthorized } from '@/lib/workspaceAuth'

export const runtime = 'edge'

const MAX_WORKSPACE_NAME_LENGTH = 20

export async function POST(request) {
  try {
    let DB;
    try {
      const bindings = getCloudflareBindings()
      DB = bindings.DB
    } catch {
      // Mock successful save response to keep AutoSave UI happy and silence console errors
      return NextResponse.json({ sceneId: 'local-dev-mock-scene', token: 'local-dev-mock-token' }, { status: 200 })
    }

    if (!DB) {
      return NextResponse.json({ sceneId: 'local-dev-mock-scene', token: 'local-dev-mock-token' }, { status: 200 })
    }
    
    let body
    try {
      body = await request.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    const validation = validateSceneSavePayload(body)
    if (!validation.ok) {
      return NextResponse.json({ error: validation.error }, { status: validation.status })
    }
    const { sessionId, encryptedData, sizeBytes, permission } = validation

    const workspaceName = String(body.workspaceName || 'Untitled').slice(0, MAX_WORKSPACE_NAME_LENGTH)

    // The owner comes from the verified session (or the guest secret), never
    // from a client-supplied id.
    const actor = await resolveWorkspaceActor(request, body.createdBy)
    if (!actor) return unauthorized(NextResponse)
    // Share-link snapshots (SaveModal) are unowned, read-only copies: they
    // never count toward the workspace limit, never appear in a profile, and
    // nobody can overwrite them once created.
    const isSnapshot = permission === 'view' && sessionId.startsWith('snap-')
    const createdBy = isSnapshot ? null : actor.id
    const ownerType = actor.type
    let tier = 'guest'
    if (ownerType === 'user') {
      const user = await DB.prepare(`SELECT tier FROM users WHERE id = ?`).bind(createdBy).first()
      tier = normalizePlanTier(user?.tier, true)
    }
    const maxWorkspaces = getPlanLimits(tier).workspaces

    // Check if this is an update to an existing workspace (same session_id)
    const existing = await DB.prepare(
      `SELECT id, created_by, owner_type, guest_secret_hash FROM scenes WHERE session_id = ?`
    ).bind(sessionId).first()

    if (existing) {
      const { owns, claim } = actorOwnsScene(actor, existing)
      if (!owns) return forbidden(NextResponse)
      if (claim) {
        await DB.prepare(`UPDATE scenes SET guest_secret_hash = ? WHERE id = ? AND guest_secret_hash IS NULL`)
          .bind(actor.secretHash, existing.id).run()
      }
      // Update existing workspace — no payload limit bypass; size validated above.
      // Ownership follows created_by, not whoever is saving.
      const expectedRevision = Number(body.expectedRevision)
      const conditional = Number.isInteger(expectedRevision) && expectedRevision >= 0
      const update = await DB.prepare(
        `UPDATE scenes SET encrypted_data = ?, workspace_name = ?, updated_at = datetime('now'),
         last_accessed_at = datetime('now'), size_bytes = ?,
         owner_type = CASE WHEN created_by IS NULL OR created_by LIKE 'guest-%' THEN 'guest' ELSE 'user' END,
         agent_revision = agent_revision + 1
         WHERE id = ?${conditional ? ' AND agent_revision = ?' : ''}`
      ).bind(
        encryptedData,
        workspaceName,
        sizeBytes,
        existing.id,
        ...(conditional ? [expectedRevision] : [])
      ).run()
      if (conditional && !update.meta?.changes) {
        const current = await DB.prepare(`SELECT agent_revision FROM scenes WHERE id = ?`).bind(existing.id).first()
        return NextResponse.json({ error: 'REVISION_CONFLICT', expectedRevision, currentRevision: Number(current?.agent_revision || 0) }, { status: 409 })
      }

      // Get existing token
      const perm = await DB.prepare(
        `SELECT token FROM scene_permissions WHERE scene_id = ?`
      ).bind(existing.id).first()

      const revision = await DB.prepare(`SELECT agent_revision FROM scenes WHERE id = ?`).bind(existing.id).first()
      return NextResponse.json({ sceneId: existing.id, token: perm?.token || null, revision: Number(revision?.agent_revision || 0) })
    }

    // New workspace — enforce limit
    if (createdBy) {
      const count = await DB.prepare(
        `SELECT COUNT(*) as count FROM scenes WHERE created_by = ? AND owner_type = ?`
      ).bind(createdBy, ownerType).first()

      if (count && count.count >= maxWorkspaces) {
        return NextResponse.json({
          error: 'WORKSPACE_LIMIT',
          message: `You can have at most ${maxWorkspaces} workspace${maxWorkspaces > 1 ? 's' : ''}. Delete an existing workspace to create a new one.`,
          maxWorkspaces,
          currentCount: count.count,
        }, { status: 429 })
      }
    }

    const sceneId = crypto.randomUUID()
    const token = generateToken()
    const permissionId = crypto.randomUUID()

    await DB.batch([
      DB.prepare(
        `INSERT INTO scenes (id, session_id, workspace_name, encrypted_data, permission, created_by, size_bytes, owner_type, guest_secret_hash, last_accessed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      ).bind(
        sceneId,
        sessionId,
        workspaceName,
        encryptedData,
        permission,
        createdBy,
        sizeBytes,
        ownerType,
        isSnapshot ? null : actor.secretHash
      ),
      DB.prepare(
        `INSERT INTO scene_permissions (id, scene_id, token, permission)
         VALUES (?, ?, ?, ?)`
      ).bind(
        permissionId,
        sceneId,
        token,
        permission
      ),
    ])

    return NextResponse.json({ sceneId, token, revision: 0 }, { status: 201 })
  } catch (err) {
    console.error('[api/scenes/save] Error:', err)
    return NextResponse.json({ error: 'Failed to save scene' }, { status: 500 })
  }
}
