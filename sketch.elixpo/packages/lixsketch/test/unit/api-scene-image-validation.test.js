import { describe, expect, it } from 'vitest'
import {
  SCENE_MAX_ENCRYPTED_BYTES,
  isValidSessionId,
  normalizeScenePermission,
  sanitizeCloudinarySegment,
  sanitizeImageFilename,
  validateImageSignPayload,
  validateSceneSavePayload,
} from '../../../../src/lib/sceneValidation.js'

describe('scene save validation', () => {
  it('accepts valid payloads and defaults omitted permission to view', () => {
    const res = validateSceneSavePayload({
      sessionId: 'snap-1234_abc',
      encryptedData: 'ciphertext-payload',
    })
    expect(res).toEqual({
      ok: true,
      sessionId: 'snap-1234_abc',
      encryptedData: 'ciphertext-payload',
      sizeBytes: 18,
      permission: 'view',
    })
  })

  it('allowlists view and edit permissions and rejects arbitrary values', () => {
    expect(normalizeScenePermission('edit')).toEqual({ ok: true, value: 'edit' })
    expect(normalizeScenePermission('view')).toEqual({ ok: true, value: 'view' })
    expect(normalizeScenePermission('')).toEqual({ ok: true, value: 'view' })
    expect(normalizeScenePermission('admin').ok).toBe(false)

    const invalid = validateSceneSavePayload({
      sessionId: 'ws-1',
      encryptedData: 'abc',
      permission: 'owner',
    })
    expect(invalid.ok).toBe(false)
    expect(invalid.status).toBe(400)
  })

  it('rejects missing fields, non-string payloads, and malformed sessionIds', () => {
    expect(validateSceneSavePayload(null).status).toBe(400)
    expect(validateSceneSavePayload([]).status).toBe(400)
    expect(validateSceneSavePayload({ sessionId: 'ws-1' }).status).toBe(400)
    expect(validateSceneSavePayload({ sessionId: '../evil', encryptedData: 'abc' }).status).toBe(400)
    expect(validateSceneSavePayload({ sessionId: 'ws/1', encryptedData: 'abc' }).status).toBe(400)
    expect(validateSceneSavePayload({ sessionId: 'ws 1', encryptedData: 'abc' }).status).toBe(400)
    expect(isValidSessionId('a'.repeat(129))).toBe(false)
    expect(isValidSessionId('valid:session_1-2')).toBe(true)
  })

  it('rejects encryptedData exceeding SCENE_MAX_ENCRYPTED_BYTES with 413', () => {
    const oversized = 'x'.repeat(SCENE_MAX_ENCRYPTED_BYTES + 1)
    const res = validateSceneSavePayload({
      sessionId: 'ws-oversized',
      encryptedData: oversized,
    })
    expect(res.ok).toBe(false)
    expect(res.status).toBe(413)
  })
})

describe('image sign validation and sanitization', () => {
  const validEnv = {
    CLOUDINARY_KEY_SECRET: 'test-secret',
    CLOUDINARY_KEY_: 'test-key',
  }

  it('returns 503 when Cloudinary env credentials are missing', () => {
    const res = validateImageSignPayload(
      { sessionId: 'ws-123', sizeBytes: 1024 },
      {}
    )
    expect(res).toEqual({
      ok: false,
      status: 503,
      error: 'Image signing is not configured',
    })
  })

  it('rejects invalid sessionId traversal/parameter characters and invalid sizes', () => {
    expect(
      validateImageSignPayload({ sessionId: '../../admin', sizeBytes: 100 }, validEnv).status
    ).toBe(400)
    expect(
      validateImageSignPayload({ sessionId: 'ws&overwrite=true', sizeBytes: 100 }, validEnv).status
    ).toBe(400)
    expect(
      validateImageSignPayload({ sessionId: 'ws-1', sizeBytes: 0 }, validEnv).status
    ).toBe(400)
    expect(
      validateImageSignPayload({ sessionId: 'ws-1', sizeBytes: -50 }, validEnv).status
    ).toBe(400)
    expect(
      validateImageSignPayload({ sessionId: 'ws-1', sizeBytes: Number.NaN }, validEnv).status
    ).toBe(400)
  })

  it('sanitizes filename injection characters before constructing folder and publicId', () => {
    expect(sanitizeCloudinarySegment('ws..//12&a=b')).toBe('ws12ab')
    expect(sanitizeImageFilename('../../evil/photo&overwrite=1.png', 'fallback')).toBe('photo_overwrite_1.png')
    expect(sanitizeImageFilename('...', 'fallback')).toBe('fallback')

    const res = validateImageSignPayload(
      {
        sessionId: 'ws_demo-1',
        sizeBytes: 2048.9,
        filename: 'nested/../img&type=upload=1',
      },
      validEnv,
      1700000000
    )
    expect(res.ok).toBe(true)
    expect(res.folder).toBe('lixsketch/ws_demo-1')
    expect(res.publicId).toBe('lixsketch/ws_demo-1/img_type_upload_1')
    expect(res.requestedBytes).toBe(2048)
    expect(res.timestamp).toBe(1700000000)
    expect(res.publicId).not.toContain('&')
    expect(res.publicId).not.toContain('=')
    expect(res.publicId).not.toContain('..')
  })
})
