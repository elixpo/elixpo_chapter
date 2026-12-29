export const SCENE_MAX_ENCRYPTED_BYTES = 12 * 1024 * 1024;
export const SCENE_SESSION_ID_MAX_LENGTH = 128;
export const VALID_SCENE_PERMISSIONS = new Set(['view', 'edit']);

const SESSION_ID_PATTERN = /^[a-zA-Z0-9._:-]+$/;
const textEncoder = new TextEncoder();

export function getUtf8ByteLength(value) {
  return textEncoder.encode(String(value || '')).byteLength;
}

export function isValidSessionId(value) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > SCENE_SESSION_ID_MAX_LENGTH) return false;
  if (value.includes('..')) return false;
  return SESSION_ID_PATTERN.test(value);
}

export function normalizeScenePermission(permission) {
  if (permission === undefined || permission === null || permission === '') {
    return { ok: true, value: 'view' };
  }
  if (typeof permission !== 'string' || !VALID_SCENE_PERMISSIONS.has(permission)) {
    return { ok: false, error: 'Invalid permission; must be "view" or "edit"' };
  }
  return { ok: true, value: permission };
}

export function validateSceneSavePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Invalid request body' };
  }
  if (
    typeof body.sessionId !== 'string' ||
    body.sessionId.length === 0 ||
    typeof body.encryptedData !== 'string' ||
    body.encryptedData.length === 0
  ) {
    return { ok: false, status: 400, error: 'Missing sessionId or encryptedData' };
  }
  if (!isValidSessionId(body.sessionId)) {
    return { ok: false, status: 400, error: 'Invalid sessionId format' };
  }
  const sizeBytes = getUtf8ByteLength(body.encryptedData);
  if (sizeBytes > SCENE_MAX_ENCRYPTED_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `Scene payload exceeds ${SCENE_MAX_ENCRYPTED_BYTES} byte limit`,
    };
  }
  const perm = normalizeScenePermission(body.permission);
  if (!perm.ok) {
    return { ok: false, status: 400, error: perm.error };
  }
  return {
    ok: true,
    sessionId: body.sessionId,
    encryptedData: body.encryptedData,
    sizeBytes,
    permission: perm.value,
  };
}

export function sanitizeCloudinarySegment(value, fallback = 'workspace', maxLength = 80) {
  const cleaned = String(value || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, maxLength);
  return cleaned || fallback;
}

export function sanitizeImageFilename(value, fallback = 'image', maxLength = 80) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const leaf = value.split(/[\\/]/).pop() || '';
  const cleaned = leaf
    .replace(/\.\.+/g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .replace(/_+/g, '_')
    .slice(0, maxLength);
  return cleaned || fallback;
}

export function validateImageSignPayload(body, env = {}, nowSec = Math.floor(Date.now() / 1000)) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Invalid request body' };
  }
  const rawSize = Number(body.sizeBytes);
  if (
    typeof body.sessionId !== 'string' ||
    body.sessionId.length === 0 ||
    !Number.isFinite(rawSize) ||
    rawSize <= 0
  ) {
    return { ok: false, status: 400, error: 'Missing sessionId or image size' };
  }
  if (!isValidSessionId(body.sessionId)) {
    return { ok: false, status: 400, error: 'Invalid sessionId format' };
  }
  const safeSession = sanitizeCloudinarySegment(body.sessionId, '');
  if (!safeSession) {
    return { ok: false, status: 400, error: 'Invalid sessionId format' };
  }
  const apiSecret = env?.CLOUDINARY_KEY_SECRET;
  const apiKey = env?.CLOUDINARY_KEY_;
  if (!apiSecret || !apiKey) {
    return { ok: false, status: 503, error: 'Image signing is not configured' };
  }
  const timestamp = Number.isFinite(Number(nowSec)) ? Math.floor(Number(nowSec)) : Math.floor(Date.now() / 1000);
  const safeFilename = sanitizeImageFilename(body.filename, `img_${timestamp}`);
  const folder = `lixsketch/${safeSession}`;
  const publicId = `${folder}/${safeFilename}`;
  return {
    ok: true,
    sessionId: body.sessionId,
    safeSession,
    safeFilename,
    requestedBytes: Math.floor(rawSize),
    timestamp,
    folder,
    publicId,
    apiSecret,
    apiKey,
  };
}
