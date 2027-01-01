export const AI_LIMITS = {
  guest: 5,
  free: 10,
  pro: 50,
  team: -1,
}

export const ALLOWED_AI_MODES = new Set([
  'text',
  'mermaid',
  'lixscript',
  'research',
  'research-lixscript',
])

export const AI_PROMPT_MAX_CHARS = 8000
export const AI_HISTORY_MAX_ITEMS = 50
export const AI_HISTORY_ITEM_MAX_CHARS = 50_000
export const AI_CONTEXT_MAX_CHARS = 100_000

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function validateAiGeneratePayload(body) {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: 'Invalid request body' }
  }

  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  if (!prompt) {
    return { ok: false, status: 400, error: 'Prompt is required' }
  }
  if (prompt.length > AI_PROMPT_MAX_CHARS) {
    return {
      ok: false,
      status: 413,
      error: `Prompt exceeds ${AI_PROMPT_MAX_CHARS} character limit`,
    }
  }

  const rawMode = body.mode
  let mode = 'text'
  if (rawMode !== undefined && rawMode !== null && rawMode !== '') {
    if (typeof rawMode !== 'string' || !ALLOWED_AI_MODES.has(rawMode)) {
      return { ok: false, status: 400, error: 'Invalid AI generation mode' }
    }
    mode = rawMode
  }

  const history = []
  if (body.history !== undefined && body.history !== null) {
    if (!Array.isArray(body.history)) {
      return { ok: false, status: 400, error: 'History must be an array' }
    }
    if (body.history.length > AI_HISTORY_MAX_ITEMS) {
      return {
        ok: false,
        status: 413,
        error: `History exceeds ${AI_HISTORY_MAX_ITEMS} message limit`,
      }
    }
    for (const msg of body.history) {
      if (!isPlainObject(msg)) {
        return { ok: false, status: 400, error: 'Invalid history message' }
      }
      if (msg.role !== 'user' && msg.role !== 'assistant') {
        continue
      }
      if (typeof msg.content !== 'string') {
        return { ok: false, status: 400, error: 'History message content must be a string' }
      }
      if (msg.content.length > AI_HISTORY_ITEM_MAX_CHARS) {
        return {
          ok: false,
          status: 413,
          error: `History message exceeds ${AI_HISTORY_ITEM_MAX_CHARS} character limit`,
        }
      }
      history.push({ role: msg.role, content: msg.content })
    }
  }

  let previousLixCode
  if (body.previousLixCode !== undefined && body.previousLixCode !== null && body.previousLixCode !== '') {
    if (typeof body.previousLixCode !== 'string') {
      return { ok: false, status: 400, error: 'previousLixCode must be a string' }
    }
    if (body.previousLixCode.length > AI_CONTEXT_MAX_CHARS) {
      return {
        ok: false,
        status: 413,
        error: `previousLixCode exceeds ${AI_CONTEXT_MAX_CHARS} character limit`,
      }
    }
    previousLixCode = body.previousLixCode
  }

  let previousDiagram
  if (body.previousDiagram !== undefined && body.previousDiagram !== null) {
    if (!isPlainObject(body.previousDiagram)) {
      return { ok: false, status: 400, error: 'previousDiagram must be an object' }
    }
    if (JSON.stringify(body.previousDiagram).length > AI_CONTEXT_MAX_CHARS) {
      return {
        ok: false,
        status: 413,
        error: `previousDiagram exceeds ${AI_CONTEXT_MAX_CHARS} character limit`,
      }
    }
    previousDiagram = body.previousDiagram
  }

  return {
    ok: true,
    prompt,
    mode,
    history,
    previousLixCode,
    previousDiagram,
  }
}

export async function checkAiQuota(DB, { userId = null, guestId = null } = {}) {
  let tier = 'guest'
  if (userId) {
    const user = await DB.prepare(`SELECT tier FROM users WHERE id = ?`).bind(userId).first()
    tier = user?.tier || 'free'
  }

  const rawLimit = AI_LIMITS[tier] ?? 10
  const col = userId ? 'user_id' : 'guest_id'
  const identifier = userId || guestId

  const result = await DB.prepare(
    `SELECT COUNT(*) as count FROM ai_usage
     WHERE ${col} = ? AND used_at >= date('now')`
  )
    .bind(identifier)
    .first()

  const used = result?.count || 0
  const allowed = rawLimit === -1 || used < rawLimit
  const limit = rawLimit === -1 ? 'unlimited' : rawLimit
  const remaining = rawLimit === -1 ? 'unlimited' : Math.max(0, rawLimit - used)

  return {
    allowed,
    used,
    limit,
    rawLimit,
    remaining,
    tier,
  }
}

export async function recordAiUsage(DB, { userId = null, guestId = null, mode = 'lixscript' } = {}) {
  const id = crypto.randomUUID()
  await DB.prepare(`INSERT INTO ai_usage (id, user_id, guest_id, mode) VALUES (?, ?, ?, ?)`)
    .bind(id, userId || null, guestId || null, mode || 'lixscript')
    .run()
  return id
}

export function formatPostUsageQuota(quota) {
  const nextUsed = quota.used + 1
  return {
    used: nextUsed,
    limit: quota.limit,
    remaining:
      quota.rawLimit === -1 ? 'unlimited' : Math.max(0, quota.rawLimit - nextUsed),
    tier: quota.tier,
  }
}
