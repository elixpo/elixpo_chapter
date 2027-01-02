import { NextResponse } from 'next/server'
import { getCloudflareBindings } from '@/lib/cloudflare'
import { getAuthenticatedUser } from '@/lib/serverAuth'
import { getCloudinaryConnection } from '@/lib/cloudinaryConnections'
import { deleteFromPersonalCloudinary, uploadToPersonalCloudinary } from '@/lib/personalCloudinary'

export const runtime = 'edge'

const MAX_PERSONAL_UPLOAD_BYTES = 20 * 1024 * 1024
const ALLOWED_TYPES = new Set(['image/avif', 'image/bmp', 'image/jpeg', 'image/png', 'image/svg+xml', 'image/webp'])

export async function POST(request) {
  const user = await getAuthenticatedUser(request)
  if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
  let DB
  let connection
  let sessionId
  let requestedPublicId
  let uploadedPublicId
  let uploadResponse
  let assetPersisted = false
  try {
    const form = await request.formData()
    const file = form.get('file')
    sessionId = String(form.get('sessionId') || '').trim()
    if (!(file instanceof File) || !sessionId) {
      return NextResponse.json({ error: 'Missing image or workspace' }, { status: 400 })
    }
    if (!ALLOWED_TYPES.has(file.type) || file.size <= 0 || file.size > MAX_PERSONAL_UPLOAD_BYTES) {
      return NextResponse.json({ error: 'Unsupported image or file exceeds 20 MB' }, { status: 413 })
    }

    DB = getCloudflareBindings().DB
    connection = await getCloudinaryConnection(DB, user.id)
    if (!connection) return NextResponse.json({ error: 'Personal Cloudinary storage is not enabled' }, { status: 409 })

    const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || 'workspace'
    const folder = `lixsketch/${user.id}/${safeSession}`
    const publicId = `img_${crypto.randomUUID()}`
    requestedPublicId = publicId
    const uploaded = await uploadToPersonalCloudinary(file, {
      cloudName: connection.cloudName,
      oauthToken: connection.oauthToken,
      folder,
      publicId,
    })
    const publicIdIsExpected = uploaded?.public_id === publicId
      || uploaded?.public_id === `${folder}/${publicId}`
    if (
      !publicIdIsExpected ||
      typeof uploaded.secure_url !== 'string' ||
      !uploaded.secure_url.trim()
    ) {
      console.error(
        '[personal-cloudinary/upload] Invalid upload response for',
        connection.cloudName,
        requestedPublicId,
      )
      if (publicIdIsExpected) {
        uploadedPublicId = uploaded.public_id
      }
      throw new Error('Cloudinary returned an invalid image response')
    }
    uploadedPublicId = uploaded.public_id
    const sizeBytes = Number.isSafeInteger(uploaded.bytes) && uploaded.bytes > 0
      ? uploaded.bytes
      : file.size
    uploadResponse = {
      url: uploaded.secure_url,
      publicId: uploaded.public_id,
      sizeBytes,
      storageProvider: 'user_cloudinary',
      cloudName: connection.cloudName,
    }

    const result = await DB.prepare(`
      INSERT INTO image_assets
        (public_id, session_id, size_bytes, status, storage_provider,
         storage_cloud_name, secure_url, uploaded_by)
      VALUES (?, ?, ?, 'complete', 'user_cloudinary', ?, ?, ?)
      ON CONFLICT(public_id) DO UPDATE SET
        size_bytes = excluded.size_bytes,
        status = 'complete',
        storage_provider = excluded.storage_provider,
        storage_cloud_name = excluded.storage_cloud_name,
        secure_url = excluded.secure_url,
        uploaded_by = excluded.uploaded_by,
        updated_at = datetime('now')
    `).bind(
      uploaded.public_id,
      sessionId,
      sizeBytes,
      connection.cloudName,
      uploaded.secure_url,
      user.id,
    ).run()
    if (result?.success !== true) {
      throw new Error('Failed to persist personal Cloudinary image metadata')
    }
    assetPersisted = true

    return NextResponse.json(uploadResponse)
  } catch (error) {
    if (uploadedPublicId && connection && !assetPersisted) {
      let confirmedNotPersisted = false
      try {
        const asset = await DB.withSession('first-primary').prepare(`
          SELECT public_id FROM image_assets
          WHERE public_id = ? AND session_id = ? AND uploaded_by = ?
            AND storage_provider = 'user_cloudinary' AND storage_cloud_name = ?
        `).bind(uploadedPublicId, sessionId, user.id, connection.cloudName).first()
        if (asset) return NextResponse.json(uploadResponse)
        confirmedNotPersisted = true
      } catch (verificationError) {
        console.error(
          '[personal-cloudinary/upload] Persistence status unknown for',
          connection.cloudName,
          uploadedPublicId,
          ':',
          verificationError?.message || verificationError,
        )
      }
      if (confirmedNotPersisted) {
        try {
          await deleteFromPersonalCloudinary(uploadedPublicId, {
            cloudName: connection.cloudName,
            oauthToken: connection.oauthToken,
          })
        } catch (cleanupError) {
          console.error(
            '[personal-cloudinary/upload] Cleanup failed for',
            connection.cloudName,
            uploadedPublicId,
            ':',
            cleanupError?.message || cleanupError,
          )
        }
      }
    }
    console.error('[personal-cloudinary/upload] Error:', error?.message || error)
    return NextResponse.json({ error: error?.message || 'Personal Cloudinary upload failed' }, { status: 502 })
  }
}
