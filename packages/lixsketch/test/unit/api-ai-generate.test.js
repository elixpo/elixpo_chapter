import { describe, expect, it } from 'vitest'
import {
  AI_CONTEXT_MAX_CHARS,
  AI_HISTORY_ITEM_MAX_CHARS,
  AI_HISTORY_MAX_ITEMS,
  AI_LIMITS,
  AI_PROMPT_MAX_CHARS,
  checkAiQuota,
  formatPostUsageQuota,
  recordAiUsage,
  validateAiGeneratePayload,
} from '../../../../src/lib/aiQuota.js'

function createMockDb({ userTier = 'free', usageCount = 0 } = {}) {
  const inserts = []
  return {
    inserts,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              if (sql.includes('FROM users')) {
                return userTier === undefined ? null : { tier: userTier }
              }
              if (sql.includes('FROM ai_usage')) {
                return { count: usageCount }
              }
              return null
            },
            async run() {
              inserts.push({ sql, args })
              return { success: true }
            },
          }
        },
      }
    },
  }
}

describe('validateAiGeneratePayload', () => {
  it('accepts valid payloads and defaults omitted mode to text', () => {
    const res = validateAiGeneratePayload({ prompt: '  Draw an architecture diagram  ' })
    expect(res).toEqual({
      ok: true,
      prompt: 'Draw an architecture diagram',
      mode: 'text',
      history: [],
      previousLixCode: undefined,
      previousDiagram: undefined,
    })
  })

  it('rejects non-object bodies, empty prompts, and unsupported modes with 400', () => {
    expect(validateAiGeneratePayload(null).status).toBe(400)
    expect(validateAiGeneratePayload([]).status).toBe(400)
    expect(validateAiGeneratePayload({ prompt: '   ' }).status).toBe(400)
    expect(validateAiGeneratePayload({ prompt: 'hello', mode: 'unknown-mode' }).status).toBe(400)
  })

  it('rejects oversized prompts, history arrays, history items, and context payloads with 413', () => {
    expect(
      validateAiGeneratePayload({ prompt: 'a'.repeat(AI_PROMPT_MAX_CHARS + 1) }).status
    ).toBe(413)

    const tooManyMessages = Array.from({ length: AI_HISTORY_MAX_ITEMS + 1 }, () => ({
      role: 'user',
      content: 'hi',
    }))
    expect(
      validateAiGeneratePayload({ prompt: 'hello', history: tooManyMessages }).status
    ).toBe(413)

    expect(
      validateAiGeneratePayload({
        prompt: 'hello',
        history: [{ role: 'assistant', content: 'x'.repeat(AI_HISTORY_ITEM_MAX_CHARS + 1) }],
      }).status
    ).toBe(413)

    expect(
      validateAiGeneratePayload({
        prompt: 'hello',
        mode: 'lixscript',
        previousLixCode: 'x'.repeat(AI_CONTEXT_MAX_CHARS + 1),
      }).status
    ).toBe(413)

    expect(
      validateAiGeneratePayload({
        prompt: 'hello',
        previousDiagram: { nodes: [{ id: '1', label: 'y'.repeat(AI_CONTEXT_MAX_CHARS) }] },
      }).status
    ).toBe(413)
  })

  it('rejects malformed history shapes and keeps valid user/assistant turns', () => {
    expect(
      validateAiGeneratePayload({ prompt: 'hello', history: 'bad' }).status
    ).toBe(400)
    expect(
      validateAiGeneratePayload({ prompt: 'hello', history: [{ role: 'user', content: 123 }] }).status
    ).toBe(400)

    const valid = validateAiGeneratePayload({
      prompt: 'Refine graph',
      mode: 'research-lixscript',
      history: [
        { role: 'user', content: 'Initial prompt' },
        { role: 'system', content: 'ignored' },
        { role: 'assistant', content: 'box a' },
      ],
      previousLixCode: 'box a',
    })
    expect(valid.ok).toBe(true)
    expect(valid.history).toEqual([
      { role: 'user', content: 'Initial prompt' },
      { role: 'assistant', content: 'box a' },
    ])
  })
})

describe('shared AI quota enforcement and recording', () => {
  it('enforces guest daily limit from AI_LIMITS', async () => {
    const allowedDb = createMockDb({ usageCount: AI_LIMITS.guest - 1 })
    const allowed = await checkAiQuota(allowedDb, { guestId: 'guest-1' })
    expect(allowed).toEqual({
      allowed: true,
      used: 4,
      limit: 5,
      rawLimit: 5,
      remaining: 1,
      tier: 'guest',
    })

    const blockedDb = createMockDb({ usageCount: AI_LIMITS.guest })
    const blocked = await checkAiQuota(blockedDb, { guestId: 'guest-1' })
    expect(blocked.allowed).toBe(false)
    expect(blocked.used).toBe(5)
    expect(blocked.rawLimit).toBe(5)
    expect(blocked.remaining).toBe(0)
  })

  it('enforces free and pro user limits and leaves team tier unlimited', async () => {
    const freeBlocked = await checkAiQuota(
      createMockDb({ userTier: 'free', usageCount: AI_LIMITS.free }),
      { userId: 'u-free' }
    )
    expect(freeBlocked.allowed).toBe(false)
    expect(freeBlocked.tier).toBe('free')

    const proAllowed = await checkAiQuota(
      createMockDb({ userTier: 'pro', usageCount: 12 }),
      { userId: 'u-pro' }
    )
    expect(proAllowed.allowed).toBe(true)
    expect(proAllowed.remaining).toBe(38)

    const team = await checkAiQuota(
      createMockDb({ userTier: 'team', usageCount: 999 }),
      { userId: 'u-team' }
    )
    expect(team).toEqual({
      allowed: true,
      used: 999,
      limit: 'unlimited',
      rawLimit: -1,
      remaining: 'unlimited',
      tier: 'team',
    })
    expect(formatPostUsageQuota(team)).toEqual({
      used: 1000,
      limit: 'unlimited',
      remaining: 'unlimited',
      tier: 'team',
    })
  })

  it('records usage row in ai_usage and computes updated quota', async () => {
    const db = createMockDb({ userTier: 'free', usageCount: 3 })
    const quota = await checkAiQuota(db, { userId: 'u-1' })
    const id = await recordAiUsage(db, { userId: 'u-1', mode: 'lixscript' })

    expect(typeof id).toBe('string')
    expect(db.inserts).toHaveLength(1)
    expect(db.inserts[0].args.slice(1)).toEqual(['u-1', null, 'lixscript'])
    expect(formatPostUsageQuota(quota)).toEqual({
      used: 4,
      limit: 10,
      remaining: 6,
      tier: 'free',
    })
  })
})
